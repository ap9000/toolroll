import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { writesSoFar } from "../sqlite-telemetry.js";
import { WORK_READ_REUSE_MS } from "../work-reads.js";
import type { HandlerContext } from "./handler-context.js";
import type { ServerRuntime } from "./runtime.js";
import { respond } from "./http.js";
import { validatorMatches, weakValidator } from "./validators.js";

const secret = randomBytes(32);

export function readKey(request: IncomingMessage, scope: unknown): string {
  const h = request.headers;
  return createHmac("sha256", secret).update(JSON.stringify([scope, request.url, h.cookie, h.authorization, h["x-toolroll-client"],
    h["x-toolroll-features"], h["x-toolroll-agents"], h["x-toolroll-alerts"], h["x-standing-orders-project"]])).digest("base64url");
}

export function readTag(key: string, body: string): string {
  return weakValidator(createHash("sha256").update(key).update(body).digest("base64url"));
}

export function unchanged(request: IncomingMessage, response: ServerResponse, tag: string): boolean {
  response.setHeader("Vary", "Cookie, Authorization, X-Toolroll-Client, X-Standing-Orders-Project, X-Toolroll-Features, X-Toolroll-Agents, X-Toolroll-Alerts");
  response.setHeader("ETag", tag);
  const condition = request.headers["if-none-match"];
  return condition?.trim() === "*" || validatorMatches(condition, tag);
}

export function conditionalReads(runtime: ServerRuntime) {
  type Entry = { body: string; tag: string; revision: string; opening: string | undefined; at: number; expiresAt: number };
  const recent = new Map<string, Entry>();
  const rows = new WeakMap<object, { key: string; tag: string; body: string }>();
  return (ctx: HandlerContext, scope: unknown, snapshot?: object) => {
    const { request, response, who } = ctx;
    const key = readKey(request, [who.name, who.via, who.role, who.via === "cookie"
      ? [who.authority, who.session.generation, who.session.projectRevision] : [who.generation, who.principal],
      ctx.project, runtime.workAccess(), runtime.liveCeiling(), runtime.identities.generation(), scope]);
    const version = runtime.workRevision;
    const current = () => version.current() + "/" + version.placement();
    const writesBefore = snapshot ? 0 : writesSoFar();
    let revision: string | null = null;
    const now = ctx.now.getTime();
    const send = (tag: string, body: string) => {
      if (unchanged(request, response, tag)) return respond(response, 304, "application/json", "");
      respond(response, 200, "application/json", body);
    };
    return {
      hit(opening?: () => string | undefined) {
        const saved = snapshot && rows.get(snapshot);
        if (saved?.key === key) { send(saved.tag, saved.body); return true; }
        const prior = recent.get(key);
        if (!prior) return false;
        const rev = revision ?? (revision = current());
        if (prior.revision !== rev) return false;
        const at = runtime.clock().getTime();
        if (!(at >= prior.at && at < prior.expiresAt) || opening?.() !== prior.opening || current() !== rev) return false;
        send(prior.tag, prior.body);
        return true;
      },
      reply(value: unknown, reusable = false, opening?: string) {
        const body = JSON.stringify(value);
        const etag = readTag(key, body);
        if (snapshot && body.length <= 128 * 1024) rows.set(snapshot, { key, tag: etag, body });
        if (reusable && !snapshot && body.length <= 64 * 1024 && writesBefore === writesSoFar()) {
          const rev = current();
          if (revision === null || revision === rev) {
            if (recent.size >= 32) recent.delete(recent.keys().next().value!);
            recent.set(key, { tag: etag, body, revision: rev, opening, at: now, expiresAt: Math.min(version.expiresAt(ctx.now), now + WORK_READ_REUSE_MS) });
          }
        }
        send(etag, body);
      },
    };
  };
}
