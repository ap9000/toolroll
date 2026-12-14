import { z } from "zod";
import { application } from "./term.js";

export const causes = {
  human_input: "paused", focus_changed: "paused", secure_field: "paused", excluded_app: "paused",
  decision_open: "paused", heartbeat_lost: "paused", lease_lost: "paused", locked: "paused", sleep: "paused", takeover: "paused",
  stopped: "revoked", stop_all: "revoked", task_stopped: "revoked", turn_stopped: "revoked",
  access_revoked: "revoked", project_disabled: "revoked", app_removed: "revoked", permissions_changed: "revoked",
  app_mismatch: "revoked", window_gone: "revoked", owner_changed: "revoked", window_mismatch: "revoked",
  term_mismatch: "revoked", launch_inactive: "revoked", ineligible: "revoked", user_switch: "revoked", logout: "revoked",
  session_mismatch: "revoked", expired: "expired", launch_ended: "completed",
} as const;
export type Cause = keyof typeof causes;
export const launchEvent = z.strictObject({
  v: z.literal("cu.v1"), launchId: z.uuid(), grantId: z.uuid().optional(), bundleId: application.optional(),
  event: z.enum(["request","grant","lease","revalidation","operation","pause","resume","stop","invalidation","takeover","handback"]),
  outcome: z.enum(["active","paused","revoked","expired","completed","refused","ok","dropped_at_pause","dropped_after_stop"]),
  cause: z.enum(Object.keys(causes) as [Cause, ...Cause[]]).optional(),
  op: z.enum(["request_view","request_human_takeover","view","control","screenshot","ax_tree","click","scroll","type","keys"]).optional(),
  role: z.enum(["AXTextField","AXTextArea","AXComboBox","AXButton","AXCheckBox","AXRadioButton","AXMenuItem","AXPopUpButton","AXLink","AXCell","AXRow","AXStaticText","AXGroup","AXImage","AXScrollArea"]).optional(),
  w: z.int().positive().max(16384).optional(), h: z.int().positive().max(16384).optional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/).optional(), recorded_late: z.literal(true).optional(),
}).refine(d => d.event !== "operation" || !!(d.bundleId && d.grantId && d.op));
export type ComputerEvent = z.infer<typeof launchEvent>;

// Release configuration. Neither the wire, pairing record nor the environment
// may select a signing identity. Keep in sync with mac/build-app.sh.
export const toolrollApp = { teamId: "R2LSGQ532L", bundleId: "com.toolroll.mac" } as const;

// The app connects before a launch exists. Do not synthesize a launch or let a
// connection supply arbitrary strings to the content-free event ledger.
export const computerEvent = z.union([launchEvent, z.strictObject({
  v: z.literal("cu.v1"), event: z.literal("connection"), outcome: z.literal("ok"),
  pid: z.int().positive(), uid: z.int().nonnegative(), sessionId: z.string().regex(/^[1-9][0-9]{0,9}$/),
  teamId: z.literal(toolrollApp.teamId), bundleId: z.literal(toolrollApp.bundleId),
  codeDirectoryHash: z.string().regex(/^[0-9a-f]{40}$/),
})]);
