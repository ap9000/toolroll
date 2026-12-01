import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as arts from "./artifacts.js";
import { openStore, type Store } from "../store.js";

const NOW = new Date("2026-11-20T12:00:00.000Z");
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 4]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const threadId = "1".repeat(32);
let dir: string, store: Store, stateRoot: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-artifacts-"))); stateRoot = join(dir, "state"); mkdirSync(stateRoot, { recursive: true });
  store = openStore(join(stateRoot, "orders.db")); store.upsertProject("/tmp/repo", "repo", NOW);
  store.handle.prepare("INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at, git_dir) VALUES (?, 'alex', 1, 'test thread', '/tmp/repo', '/tmp/clone', 'dc/1', ?, 'claude', 'sonnet', ?, ?, '/tmp/git')").run(threadId, "a".repeat(40), NOW.toISOString(), NOW.toISOString());
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

describe("artifacts primitives", () => {
  test("MIME sniff and filename sanitization", () => {
    for (const [buf, mime] of [[PNG_BYTES, "image/png"], [JPEG_BYTES, "image/jpeg"], [Buffer.from("GIF89a"), "image/gif"], [Buffer.from("RIFF1234WEBP"), "image/webp"], [Buffer.from("<svg></svg>"), null]] as const) expect(arts.detectSafeImageMime(buf)).toBe(mime);
    expect(arts.sanitizeArtifactFilename("../../etc/passwd\x00.png", ".bin")).toBe("passwd_.png");
    expect(arts.sanitizeArtifactFilename("", ".png")).toBe("artifact.png");
  });

  test("save, list, read, headers, spoof rejection, workspace capture & base64 extraction", () => {
    const saved = arts.saveDirectChatArtifact(store, { stateRoot, threadId, turnId: null, kind: "output", mimeType: "image/png", filename: "../photo.png", bytes: PNG_BYTES, now: NOW });
    expect(saved.ok).toBe(true); if (!saved.ok) return;
    const listed = arts.listArtifactsForThread(store, threadId); expect(listed).toHaveLength(1); expect(listed[0]!.filename).toBe("photo.png");
    const loaded = arts.getDirectChatArtifact(store, stateRoot, threadId, saved.artifact.id);
    expect(loaded).not.toBeNull(); expect(loaded!.bytes.equals(PNG_BYTES)).toBe(true);
    expect(arts.imageContentHeaders(saved.artifact)).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff" });
    expect(arts.saveDirectChatArtifact(store, { stateRoot, threadId, turnId: null, kind: "output", mimeType: "image/png", filename: "spoof.png", bytes: Buffer.from("<svg>evil</svg>"), now: NOW })).toMatchObject({ ok: false });

    const clone = join(dir, "clone"); mkdirSync(join(clone, "out"), { recursive: true }); writeFileSync(join(clone, "before.png"), PNG_BYTES);
    const snap = arts.snapshotWorkspaceImages(clone); expect(snap.has("before.png")).toBe(true);
    writeFileSync(join(clone, "out", "new.png"), PNG_BYTES); symlinkSync(join(clone, "before.png"), join(clone, "out", "link.png"));
    const turnId = "2".repeat(32);
    store.handle.prepare("INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, created_at) VALUES (?, ?, 1, 'hi', '/tmp/log', '/tmp/err', 'completed', ?)").run(turnId, threadId, NOW.toISOString());
    const captured = arts.captureNewWorkspaceArtifacts(store, { stateRoot, threadId, turnId, clonePath: clone, before: snap, now: NOW });
    expect(captured).toHaveLength(1); expect(captured[0]!.filename).toBe("new.png");
    const extracted = arts.extractBase64ImagesFromLine(JSON.stringify({ type: "image", source: { type: "base64", data: PNG_BYTES.toString("base64") } }), "claude");
    expect(extracted).toHaveLength(1); expect(extracted[0]!.bytes.equals(PNG_BYTES)).toBe(true);
  });
});
