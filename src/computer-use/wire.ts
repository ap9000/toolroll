import { z } from "zod";
import { hasDisguisedText } from "../decision.js";
import { launchEvent } from "./events.js";
import { application } from "./term.js";

const line = z.string().trim().min(1).max(240).refine(s => !hasDisguisedText(s) && !/[\n\t\r]/.test(s));
const windowId = z.int().positive().max(0xffffffff);
const windowArgs = { windowId: windowId.optional() };
export const operation = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("request_view"), arguments: z.strictObject({ app: application, purpose: line }) }),
  z.strictObject({ name: z.literal("screenshot"), arguments: z.strictObject(windowArgs) }),
  z.strictObject({ name: z.literal("ax_tree"), arguments: z.strictObject(windowArgs) }),
  z.strictObject({ name: z.literal("request_human_takeover"), arguments: z.strictObject({ ...windowArgs, reason: line }) }),
]);
export type Operation = z.infer<typeof operation>;
export const viewTools = operation.options.map(schema => ({
  name: schema.shape.name.value,
  inputSchema: z.toJSONSchema(schema.shape.arguments, { target: "draft-7" }),
}));

const identity = { uid: z.int().nonnegative(), sessionId: z.string().min(1).max(32) };
const windowFields = {
  ...identity, bundleId: application, windowId,
  codeRequirement: z.string().regex(/^[A-Z0-9]{10}:[a-zA-Z0-9.]+$/),
};
const selected = z.strictObject(windowFields).refine(w => w.codeRequirement.endsWith(":" + w.bundleId));
const binding = z.strictObject({
  ...windowFields, grantId: z.uuid(), launchId: z.uuid(),
});
export type Binding = z.infer<typeof binding>;
const text = z.string().max(8192);
const size = z.int().positive().max(16384);
const observation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("screenshot"), target: binding, w: size, h: size,
    png: z.base64().min(32).max(4 * 1024 * 1024), ocr: text.optional() }),
  z.strictObject({ type: z.literal("ax_tree"), target: binding,
    nodes: z.array(z.strictObject({ role: launchEvent.shape.role.unwrap(),
      parent: z.int().nonnegative().nullable(), title: text.optional(), value: text.optional() })).max(2048) }),
]);
export type Observation = z.infer<typeof observation>;
const reason = z.enum(["human_input","focus_changed","secure_field","excluded_app","decision_open","locked","sleep",
  "permissions_changed","app_mismatch","window_gone","owner_changed","window_mismatch","user_switch","logout",
  "session_mismatch","stopped","stop_all","takeover","heartbeat_lost"]);
export const appReply = z.union([
  z.strictObject({ type: z.literal("selected"), window: selected }),
  z.strictObject({ type: z.literal("allow"), title: z.string().max(1024), decisionId: z.uuid(), duration: z.enum(["launch","15m"]) }),
  z.strictObject({ type: z.literal("cancel") }),
  z.strictObject({ type: z.literal("interrupted"), cause: reason }),
  z.strictObject({ type: z.literal("continued"), target: binding }),
  z.strictObject({ type: z.literal("stopped") }),
  observation,
]);
export const appSignal = z.union([
  z.strictObject({ type: z.literal("ready"), ...identity }),
  z.strictObject({ type: z.literal("interrupt"), ...identity, cause: reason }),
  z.strictObject({ type: z.literal("resume"), ...identity, grantId: z.uuid() }),
]);
export type Signal = z.infer<typeof appSignal>;
export type Command =
  | { type: "pick"; launchId: string; person: string; bundleId: string; purpose: string }
  | { type: "consent"; launchId: string; decisionId: string; window: z.infer<typeof selected>;
      heading: string; notice: string; exposure: string; allowed: string; durations: { launch: string; "15m": string }; accept: string; cancel: string }
  | { type: "screenshot" | "ax_tree" | "preview" | "active"; target: Binding; expiresAt: number }
  | { type: "restore"; target: Binding; expiresAt: number; reason: string }
  | { type: "pause"; launchId: string; reason: string; message?: string }
  | { type: "cancel" | "release" | "stop"; launchId: string };
export type Reply = z.infer<typeof appReply>;
export type App = {
  person: string;
  ask: (command: Command, answer: (reply: Reply) => void) => () => void;
  tell: (command: Command) => void;
};
export const MAX_FRAME = 8 * 1024 * 1024;
