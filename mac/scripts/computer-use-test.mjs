// The Swift test owns this supervisor. Only the disposable console owns the
// listener. Both the relay and the app see the real PID on their own stream.
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isolatedEnvironment, assertIsolated } from "../../scripts/isolated-env.mjs";
import { openStore } from "../../dist/store.js";
import { addApprover } from "../../dist/scope.js";
import { audit } from "../../dist/computer-use/ledger.js";
import { leases } from "../../dist/computer-use/lifecycle.js";
import { connectedPeer, connections } from "../../dist/computer-use/native.js";
import { acceptComputerPeer } from "../../dist/computer-use/peer.js";
import { checkedPeer, verifyPeer } from "../../dist/computer-use/relay.js";

const hex = bytes => randomBytes(bytes).toString("hex");
const database = root => join(root, "fixture.db");

// CU-0 deliberately exposes no grant operations. Seed one synthetic, inert
// lease in this throwaway store and mirror the same ids in the app.
function seed(store, { launch, grant, peer }, { uid, sessionId }) {
  const db = store.handle;
  db.prepare(`INSERT INTO computer_use_launch
    (launch_id,kind,turn_id,thread_id,person,repo,provider,model,peer_id,uid,session_id,
      terms_json,credential_hash,expires_at,state)
    VALUES (?,'chat','turn','thread','fixture','/fixture','codex','model',?,?,?,'{}',?,?,'active')`)
    .run(launch, peer, uid, sessionId, hex(32), Date.now() + 60000);
  db.prepare(`INSERT INTO computer_use_grant VALUES (?,?,'view',?,?,'com.figma.Desktop','fixture',7,
    'hash',?,'fixture','mac',?,'active',NULL)`).run(grant, launch, uid, sessionId, Date.now() + 60000, randomUUID());
  leases.set(store, { launchId: launch, grantId: grant, uid, sessionId, state: "active", pausedReason: null });
}

async function serve(input) {
  const { root, mode, peer, spki, pid } = input;
  const name = hex(8) + ".sock", secret = hex(32);
  const store = openStore(database(root)), db = store.handle;
  assert.ok(addApprover(store, "fixture", new Date()).ok);
  db.prepare(`INSERT INTO console_instance(id,secret,pid,port,build,socket,cu_socket,started_at,key_epoch)
    VALUES(1,?,?,4321,'fixture',?,?,?,?)`).run(secret, process.pid, hex(8) + ".sock", name, new Date().toISOString(), hex(16));
  const run = join(root, ".toolroll-run");
  mkdirSync(run, { mode: 0o700 });
  const server = createServer({ pauseOnConnect: true });
  server.listen(join(run, name));
  await once(server, "listening");
  process.send("ready");
  const [socket] = await once(server, "connection");
  const identity = checkedPeer(await verifyPeer(socket));
  if (mode === "adhoc") {
    assert.ok(!identity.ok && identity.reason === "peer_unsigned");
    assert.equal(socket.bytesRead, 0);
    socket.destroy();
  } else {
    assert.ok(identity.ok && identity.pid === pid, "signed positive control failed");
    if (mode === "control") {
      socket.destroy();
    } else {
      const { teamId, bundleId, codeDirectoryHash, uid, sessionId } = identity;
      db.prepare("INSERT INTO computer_use_peer VALUES (?,?,?,?,?,'fixture','today',?,?)")
        .run(peer, spki, teamId, bundleId, codeDirectoryHash, uid, sessionId);
      seed(store, input, identity);
      if (mode === "CU26") {
        // A hosted Mac has one graphical login. Change only the peer's
        // session after native verification, leaving the console's intact.
        const other = { ...identity, sessionId: sessionId === "1" ? "2" : "1" };
        assert.equal(checkedPeer(other).reason, "different_session");
        await acceptComputerPeer(store, socket, name, () => secret, async () => other);
        assert.ok(socket.destroyed && socket.bytesWritten === 0);
        assert.equal(connectedPeer(store), null);
        assert.ok(!leases.has(store));
        assert.equal(db.prepare("SELECT state FROM computer_use_launch").get().state, "revoked");
        const row = db.prepare("SELECT state,reason FROM computer_use_grant").get();
        assert.ok(row.state === "revoked" && row.reason === "session_mismatch");
      } else {
        assert.equal(mode, "CU12");
        await acceptComputerPeer(store, socket, name, () => secret, async () => identity);
        // Observe after the production parser, including fragmented lines.
        let pending = "";
        socket.on("data", data => {
          pending += data.toString("ascii");
          const lines = pending.split("\n");
          pending = lines.pop();
          for (const line of lines) {
            const frame = JSON.parse(line);
            if (frame.type === "pong" && frame.replyId === 3) {
              assert.equal(connectedPeer(store)?.peerId, peer);
              assert.equal(connections.get(store)?.app?.person, "fixture");
              assert.equal(leases.get(store)?.state, "active");
              process.send("heartbeat");
            }
          }
        });
        return;
      }
    }
  }
  // Keep the socket pathname alive through the app's own PID and file checks.
  process.send("verified");
  await once(process, "message");
  server.close();
  store.close();
  process.disconnect();
}

function replay(root, { launch, grant }) {
  const rows = readFileSync(join(root, "computer-use.log"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => [r.event, r.cause, r.outcome]),
    [["pause", "heartbeat_lost", "paused"], ["stop", "stopped", "revoked"]]);
  const store = openStore(database(root));
  try {
    for (const row of rows) {
      assert.equal(row.launchId, launch);
      assert.equal(row.grantId, grant);
      store.transact(() => audit(store, row, new Date(), true));
    }
    const saved = store.handle.prepare("SELECT detail FROM action_ledger WHERE source='computer'").all();
    assert.equal(saved.filter(r => JSON.parse(r.detail).recorded_late === true).length, 2);
  } finally { store.close(); }
}

async function verify(mode) {
  const root = mkdtempSync("/private/tmp/cu-");
  const ids = { peer: randomUUID(), launch: randomUUID(), grant: randomUUID() };
  let app, host;
  try {
    const { env } = isolatedEnvironment({ root });
    function checkedEnv() { assertIsolated(env, { root }); return env; }
    const bundle = mode === "adhoc" ? "Replacement" : "Toolroll";
    const executable = join(import.meta.dirname, "../build/verification", bundle + ".app/Contents/MacOS/ToolrollApp");
    app = spawn(executable, [mode, root, ids.peer, ids.launch, ids.grant], { env: checkedEnv(), cwd: root, stdio: ["pipe", "pipe", "ignore"] });
    const done = once(app, "exit");
    const untilExit = (event, exit) => Promise.race([
      event, exit.then(() => { throw Error("Fixture exited before its reply"); }),
    ]);
    const output = createInterface({ input: app.stdout });
    const [spki] = await untilExit(once(output, "line"), done);
    assert.ok(/^[A-Za-z0-9+/=]{124}$/.test(spki));
    host = fork(import.meta.filename, [], { cwd: root, env: checkedEnv() });
    const ended = once(host, "exit");
    host.send({ mode, root, ...ids, spki, pid: app.pid });
    // Node also passes the handle sent with a message, or undefined, as a second value.
    const [ready] = await untilExit(once(host, "message"), ended);
    assert.equal(ready, "ready");
    app.stdin.end("ready\n");
    const [result] = await untilExit(once(host, "message"), ended);
    if (mode === "CU12") {
      assert.equal(result, "heartbeat");
      const stopped = once(output, "line");
      const start = performance.now();
      assert.ok(host.kill("SIGKILL"));
      assert.deepEqual(await stopped, ["stopped"]);
      assert.ok(performance.now() - start <= 3000, "lease outlived heartbeat deadline");
      assert.deepEqual(await ended, [null, "SIGKILL"]);
      replay(root, ids);
    } else {
      assert.equal(result, "verified");
    }
    assert.deepEqual(await done, [0, null]);
    if (mode !== "CU12") {
      host.send("finished");
      assert.deepEqual(await ended, [0, null]);
    }
  } finally {
    for (const child of [app, host]) if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
}

async function verifyView(mode) {
  const root = mkdtempSync("/private/tmp/cu-view-");
  let sibling, app;
  try {
    const { env } = isolatedEnvironment({ root });
    function checkedEnv() { assertIsolated(env, { root }); return env; }
    function executable(name) {
      return join(import.meta.dirname, "../build/verification", name + ".app/Contents/MacOS/ToolrollApp");
    }
    let pid = process.pid;
    if (mode === "CU7") {
      // Keep the same-identifier replacement blocked on the normal fixture handshake.
      sibling = spawn(executable("Replacement"), ["adhoc", root, randomUUID(), randomUUID(), randomUUID()],
        { cwd: root, env: checkedEnv(), stdio: ["pipe", "pipe", "ignore"] });
      const lines = createInterface({ input: sibling.stdout });
      const [publicKey] = await once(lines, "line");
      assert.match(publicKey, /^[A-Za-z0-9+/=]{124}$/);
      pid = sibling.pid;
    }
    app = spawn(executable("Toolroll"), [mode, String(pid)], { cwd: root, env: checkedEnv(), stdio: "ignore" });
    assert.deepEqual(await once(app, "exit"), [0, null]);
    if (sibling) assert.equal(sibling.exitCode, null);
  } finally {
    for (const child of [app, sibling]) if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
}

const watchdog = setTimeout(() => process.exit(1), 30000); // guard: bound a missing app or console reply
watchdog.unref();
if (process.send) await serve((await once(process, "message"))[0]);
else if (process.argv[2] === "CU1") { await verify("control"); await verify("adhoc"); }
else if (["CU7", "CU8", "CU13", "CU14"].includes(process.argv[2])) {
  await verifyView(process.argv[2]);
  if (process.argv[2] === "CU13") await verifyView("CU13AX");
} else await verify(process.argv[2]);
