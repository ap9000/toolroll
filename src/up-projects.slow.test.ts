/**
 * `toolroll up` — saved projects folder reconnect, hot project enrollment, deferred
 * projects away at start, and live CLI/lead project add & remove proofs.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { runOperate, upNarrowDeferred } from "./operate.js";
import { run as execRun } from "./exec.js";
import { type Runner as CommandRunner } from "./builder.js";
import { openStore } from "./store.js";
import { addApprover } from "./scope.js";
import { addRepos, loadProjectRegistry, registryRemovals, updateRepos } from "./repos.js";
import { freePorts } from "../test/free-port.js";
import { createUpFixture, upGit, type UpFixture } from "../test/up-harness.js";

let fx: UpFixture;

beforeEach(async () => {
  fx = await createUpFixture();
});
afterEach(() => {
  fx.cleanup();
});

describe("toolroll up — saved and hot projects", () => {
  test("the saved projects folder reconnects projects when started outside a repository", async ({ onTestFinished }) => {
    const [p7, p8] = await freePorts(2);
    expect(await fx.up(["--project-root", fx.base], p7)).toBe(0);
    fx.lines = [];
    const repo = realpathSync(fx.repo);
    let ready: () => void = () => {};
    let connected: () => void = () => {};
    const startup = new Promise<void>(resolve => { ready = resolve; });
    const connection = new Promise<void>(resolve => { connected = resolve; });
    let finished = false;
    const previous = process.cwd();
    process.chdir(fx.base);
    const running = runOperate(
      "up",
      ["--port", String(p8), "--json"],
      line => { fx.lines.push(line); ready(); },
      {
        databaseFile: fx.db,
        openDatabase: file => {
          const store = openStore(file);
          const startEpisode = store.startWatchEpisode.bind(store);
          store.startWatchEpisode = (episode, now) => {
            const result = startEpisode(episode, now);
            if (episode.repo === repo) connected();
            return result;
          };
          return store;
        },
      },
    ).finally(() => { finished = true; process.chdir(previous); });
    // The startup envelope lists only what has connected by then, and a busy database puts a saved project off to its
    // next try. So this waits for the connection itself; a short --for trial would test how quick the machine is.
    onTestFinished(async () => {
      if (!finished) process.emit("SIGINT");
      await running;
    });
    const stoppedEarly = running.then(code => { throw new Error(`up stopped before the connection was observed (exit ${code})`); });
    await Promise.race([Promise.all([startup, connection]), stoppedEarly]);
    expect(finished).toBe(false);
    expect(fx.envelope()).toMatchObject({ ok: true });
    const store = openStore(fx.db);
    try {
      expect(store.getRunner(String(fx.envelope()["runner"]))?.runner).toMatchObject({ repos: [repo], retiredAt: null });
    } finally {
      store.close();
    }
    process.emit("SIGINT");
    expect(await running).toBe(0);
    expect(await loadProjectRegistry(join(fx.base, "repos.json"))).toMatchObject({ roots: [realpathSync(fx.base)] });
  });

  test("a fresh --laptop start inside a git repo admits the implicit CWD before the console binds", async () => {
    const [p] = await freePorts(1);
    const previous = process.cwd();
    let code: number;
    try {
      process.chdir(fx.repo);
      code = await runOperate(
        "up",
        ["--laptop", "--no-open", "--port", String(p), "--for", "900", "--json"],
        line => fx.lines.push(line),
        { databaseFile: fx.db, upSeams: { home: fx.base } },
      );
    } finally {
      process.chdir(previous);
    }

    expect(code!).toBe(0);
    expect(fx.envelope()).toMatchObject({ ok: true, repos: [realpathSync(fx.repo)] });
  });

  test("a project added while up is running connects without a restart", async ({ onTestFinished }) => {
    const [p6] = await freePorts(1);
    const secondPath = join(fx.base, "second-project");
    execFileSync("mkdir", ["-p", secondPath]);
    const second = realpathSync(secondPath);
    upGit(["init", "-q"], second);
    writeFileSync(join(second, "README.md"), "second\n");
    upGit(["add", "."], second);
    upGit(["commit", "-qm", "first"], second);

    let ready: () => void = () => {};
    let connected: () => void = () => {};
    const startup = new Promise<void>(resolve => { ready = resolve; });
    const connection = new Promise<void>(resolve => { connected = resolve; });
    let finished = false;
    const running = runOperate(
      "up",
      ["--repo", fx.repo, "--project-root", fx.base, "--port", String(p6), "--json"],
      line => { fx.lines.push(line); ready(); },
      {
        databaseFile: fx.db,
        openDatabase: file => {
          const store = openStore(file);
          const startEpisode = store.startWatchEpisode.bind(store);
          store.startWatchEpisode = (episode, now) => {
            const result = startEpisode(episode, now);
            // Observe the real durable connection; retain every production write.
            if (episode.repo === second) connected();
            return result;
          };
          return store;
        },
      },
    ).finally(() => { finished = true; });
    // This journey owns shutdown. A short --for trial could expire before
    // the async registry write/refresh under parallel load, testing shutdown
    // timing instead of hot project enrollment. The suite deadline is unchanged.
    onTestFinished(async () => {
      if (!finished) process.emit("SIGINT");
      await running;
    });
    try {
      const stoppedEarly = running.then(code => { throw new Error(`up stopped before the connection was observed (exit ${code})`); });
      await Promise.race([startup, stoppedEarly]);
      expect(fx.envelope()).toMatchObject({ ok: true, repos: [realpathSync(fx.repo)] });
      const runnerName = String(fx.envelope()["runner"]);

      const registry = join(fx.base, "repos.json");
      const added = await updateRepos(registry, current => addRepos(current, [second]));
      expect(added).toMatchObject({ ok: true });
      await Promise.race([connection, stoppedEarly]);

      const store = openStore(fx.db);
      try {
        expect(finished).toBe(false);
        expect(store.getRunner(runnerName)?.runner).toMatchObject({ repos: expect.arrayContaining([second]), retiredAt: null });
        expect(store.latestWatchEpisode(second)).toMatchObject({ repo: second, runner: runnerName });
      } finally {
        store.close();
      }
      expect(await loadProjectRegistry(registry)).toMatchObject({ roots: [realpathSync(fx.base)], repos: expect.arrayContaining([realpathSync(fx.repo), second]) });
    } finally {
      if (!finished) process.emit("SIGINT");
      await running;
    }
    expect(await running).toBe(0);
  });

  // A saved project away at start (a drive not connected, an iCloud folder macOS is holding), saved before this start,
  // outside every projects folder and with no recorded admission: only the start's own saved-list authority can
  // connect it, as a restart would — and only as the very folder that was saved, and only while it is still saved.
  describe("saved projects away at start", () => {
    let elsewhere: string;
    let later: string;
    const registry = () => join(fx.base, "repos.json");
    beforeEach(async () => {
      elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "so-up-later-")));
      later = join(elsewhere, "later-project");
      expect(await updateRepos(registry(), current => addRepos(current, [later]))).toMatchObject({ ok: true });
    });
    afterEach(() => rmSync(elsewhere, { recursive: true, force: true }));
    const makeRepo = (path: string) => {
      execFileSync("mkdir", ["-p", path]);
      upGit(["init", "-q"], path);
      writeFileSync(join(path, "README.md"), "later\n");
      upGit(["add", "."], path);
      upGit(["commit", "-qm", "first"], path);
    };
    /** `up` with only saved projects (no --repo, nothing inferred from where it runs), its lines and episodes watched. */
    const startUp = (port: number, seams: { gitRunner?: CommandRunner; inferProjectFromCwd?: boolean } = {}) => {
      const episodes: string[] = [];
      const heard: string[] = [];
      const waiters: { match: (line: string) => boolean; done: () => void }[] = [];
      const said = (match: (line: string) => boolean) => new Promise<void>(done => {
        if (heard.some(match)) done(); else waiters.push({ match, done });
      });
      const hear = (line: string) => { heard.push(line); for (const one of [...waiters]) if (one.match(line)) { waiters.splice(waiters.indexOf(one), 1); one.done(); } };
      const onLine = (line: string) => { fx.lines.push(line); hear(line); };
      const stderr = process.stderr.write.bind(process.stderr);
      // --json sends progress lines to stderr: read them there too.
      process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { for (const line of String(chunk).split("\n")) if (line !== "") hear(line); return (stderr as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
      let finished = false;
      const running = runOperate("up", ["--port", String(port), "--json"], onLine, {
        databaseFile: fx.db,
        inferProjectFromCwd: false,
        ...seams,
        openDatabase: file => {
          const store = openStore(file);
          const startEpisode = store.startWatchEpisode.bind(store);
          store.startWatchEpisode = (episode, now) => { episodes.push(episode.repo); return startEpisode(episode, now); };
          return store;
        },
      }).finally(() => { finished = true; process.stderr.write = stderr; });
      const stop = async () => { if (!finished) process.emit("SIGINT"); return running; };
      return { running, episodes, said, stop };
    };
    const runnerRepos = (name: string) => { const store = openStore(fx.db); try { return store.getRunner(name)?.runner.repos ?? []; } finally { store.close(); } };
    const runnerDeferredRepos = (name: string) => { const store = openStore(fx.db); try { return store.getRunner(name)?.runner.deferredRepos ?? []; } finally { store.close(); } };

    test("with nothing else to serve it still starts, then connects the project once it's back", async ({ onTestFinished }) => {
      const [p9] = await freePorts(1);
      const up = startUp(p9);
      onTestFinished(async () => { await up.stop(); });
      await up.said(line => line.startsWith("{"));
      expect(fx.envelope()).toMatchObject({ ok: true, repos: [] });
      expect(runnerRepos(String(fx.envelope()["runner"]))).toEqual([]);
      expect(runnerDeferredRepos(String(fx.envelope()["runner"]))).toContain(later);
      makeRepo(later);
      await up.said(line => line.includes(`saved project is back — connecting ${later}`));
      await vi.waitFor(() => expect(up.episodes).toContain(later), { timeout: 10_000 });
      expect(runnerRepos(String(fx.envelope()["runner"]))).toEqual([later]);
      expect(runnerDeferredRepos(String(fx.envelope()["runner"]))).toEqual([]);
      expect(await up.stop()).toBe(0);
    });

    test("a saved folder that comes back inside another checkout never connects that checkout", async ({ onTestFinished }) => {
      const [p10] = await freePorts(1);
      // Saved: outer/inner. It comes back as a plain folder, so git finds the checkout around it.
      const outer = join(elsewhere, "outer"), inner = join(outer, "inner");
      expect(await updateRepos(registry(), current => addRepos(current, [inner]))).toMatchObject({ ok: true });
      const up = startUp(p10);
      onTestFinished(async () => { await up.stop(); });
      await up.said(line => line.startsWith("{"));
      makeRepo(outer);
      execFileSync("mkdir", ["-p", inner]);
      await up.said(line => line.includes(`saved project not connected — ${inner} came back as part of ${outer}`));
      expect(runnerRepos(String(fx.envelope()["runner"]))).not.toContain(outer);
      expect(up.episodes).not.toContain(outer);
      expect(await up.stop()).toBe(0);
    });

    test("removed and saved again while its proof is under way, it never connects on the start's authority", async ({ onTestFinished }) => {
      const [p11] = await freePorts(1);
      let release: () => void = () => {};
      const held = new Promise<void>(done => { release = done; });
      let proving: () => void = () => {};
      const asked = new Promise<void>(done => { proving = done; });
      let armed = false;
      const gitRunner: CommandRunner = async (file, args, options) => {
        if (armed && options?.cwd === later) { proving(); await held; }
        return execRun(file, [...args], { ...(options?.cwd === undefined ? {} : { cwd: options.cwd }), timeoutMs: 10_000 });
      };
      const up = startUp(p11, { gitRunner });
      onTestFinished(async () => { release(); await up.stop(); });
      await up.said(line => line.startsWith("{"));
      makeRepo(later);
      armed = true;
      await asked;
      // While the proof waits, the person removes it and saves it again; then the proof answers.
      expect(await updateRepos(registry(), current => current.filter(one => one !== later))).toMatchObject({ ok: true });
      expect(await updateRepos(registry(), current => addRepos(current, [later]))).toMatchObject({ ok: true });
      release();
      await up.said(line => line.includes(`saved project not connected — ${later} was removed while it was away`));
      // Saved again, it is an ordinary addition: without an admission it isn't connected.
      await up.said(line => line.includes(`project not connected — ${later}`));
      expect(runnerRepos(String(fx.envelope()["runner"]))).not.toContain(later);
      expect(up.episodes).not.toContain(later);
      expect(await up.stop()).toBe(0);
    });

    test("a saved folder that comes back leading somewhere else never connects where it leads", async ({ onTestFinished }) => {
      const [p12] = await freePorts(1);
      const other = join(elsewhere, "other");
      const up = startUp(p12);
      onTestFinished(async () => { await up.stop(); });
      await up.said(line => line.startsWith("{"));
      makeRepo(other);
      symlinkSync(other, later);
      await up.said(line => line.includes(`saved project not connected — ${later} now leads to ${other}`));
      expect(runnerRepos(String(fx.envelope()["runner"]))).not.toContain(other);
      expect(up.episodes).not.toContain(other);
      expect(await up.stop()).toBe(0);
    });

    test("a removed project is let go while another saved project is away", async ({ onTestFinished }) => {
      const [p13] = await freePorts(1);
      const kept = join(elsewhere, "kept");
      makeRepo(kept);
      expect(await updateRepos(registry(), current => addRepos(current, [kept]))).toMatchObject({ ok: true });
      const up = startUp(p13);
      onTestFinished(async () => { await up.stop(); });
      await up.said(line => line.startsWith("{"));
      expect(fx.envelope()).toMatchObject({ ok: true, repos: [kept] });
      // `later` is still away; removing `kept` lets it go regardless.
      expect(await updateRepos(registry(), current => current.filter(one => one !== kept))).toMatchObject({ ok: true });
      await up.said(line => line.includes("project removed — kept is no longer built here"));
      expect(runnerRepos(String(fx.envelope()["runner"]))).not.toContain(kept);
      expect(await up.stop()).toBe(0);
    });

    test("every removal from the saved list is counted under its lock, before the list changes", async () => {
      expect(registryRemovals(registry())).toEqual({});
      await updateRepos(registry(), current => current.filter(one => one !== later));
      await updateRepos(registry(), current => addRepos(current, [later]));
      await updateRepos(registry(), current => current.filter(one => one !== later));
      expect(registryRemovals(registry())).toEqual({ [later]: 2 });
      writeFileSync(`${registry()}.removals.json`, "not json");
      expect(registryRemovals(registry())).toBeNull();
    });

    test("a worker's report only narrows what the next worker gets", () => {
      expect(upNarrowDeferred(["/a", "/b"], ["/b", "/c"])).toEqual(["/b"]);
      expect(upNarrowDeferred(["/a"], [])).toEqual([]);
    });

    test("console answers and shows checking… for unavailable saved projects before all probes finish, then fills in", async ({ onTestFinished }) => {
      const [p14] = await freePorts(1);
      const saved: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const one = join(elsewhere, `unavailable-${i}`);
        if (i === 1) makeRepo(one);
        else execFileSync("mkdir", ["-p", one]);
        saved.push(one);
      }
      // Replace `later` with the 10 saved projects so we prove startup against 10 held probes.
      expect(await updateRepos(registry(), () => saved)).toMatchObject({ ok: true });
      let releaseProbes: () => void = () => {};
      const probesHeld = new Promise<void>(done => { releaseProbes = done; });
      const gitRunner: CommandRunner = async (file, args, options) => {
        if (options?.cwd !== undefined && saved.includes(options.cwd)) {
          await probesHeld;
        }
        return execRun(file, [...args], { ...(options?.cwd === undefined ? {} : { cwd: options.cwd }), timeoutMs: 10_000 });
      };
      const up = startUp(p14, { gitRunner });
      onTestFinished(async () => { releaseProbes(); await up.stop(); });

      // Console must bind and answer /healthz BEFORE the 10 saved-project probes are released.
      const baseUrl = `http://127.0.0.1:${p14}`;
      await vi.waitFor(async () => {
        const res = await fetch(`${baseUrl}/healthz`);
        expect(res.status).toBe(200);
      }, { timeout: 4_000, interval: 50 });

      await up.said(line => line.startsWith("{"));
      const envelope = fx.envelope();
      const runnerName = String(envelope["runner"]);
      const [owner = "", password = ""] = readFileSync(String(envelope["passwordFile"]), "utf8").trim().split(" ");
      const cookie = ((await fetch(`${baseUrl}/login`, {
        method: "POST",
        body: new URLSearchParams({ name: owner, token: password }),
        redirect: "manual",
      })).headers.get("set-cookie") ?? "").split(";")[0]!;

      // While probes are still blocked, /projects answers immediately and marks unavailable projects "checking…".
      const beforeProjects = await fetch(`${baseUrl}/projects`, { headers: { cookie } });
      expect(beforeProjects.status).toBe(200);
      const beforeHtml = await beforeProjects.text();
      expect(beforeHtml).toContain("checking…");
      expect(beforeHtml).toContain("unavailable-1");
      expect(beforeHtml).toContain("unavailable-10");

      // Release all 10 probes: unavailable-1 (valid git repo) fills in; unavailable-2..10 transition from checking… to Unavailable.
      releaseProbes();
      await vi.waitFor(() => {
        expect(runnerRepos(runnerName)).toContain(saved[0]);
      }, { timeout: 10_000, interval: 50 });
      expect(runnerDeferredRepos(runnerName)).not.toContain(saved[0]);
      expect(runnerDeferredRepos(runnerName)).toContain(saved[9]);
      let afterHtml = "";
      await vi.waitFor(async () => {
        const afterProjects = await fetch(`${baseUrl}/projects`, { headers: { cookie } });
        expect(afterProjects.status).toBe(200);
        afterHtml = await afterProjects.text();
        expect(afterHtml).toContain("/projects/unavailable-1");
        expect(afterHtml).toContain("Unavailable");
        expect(afterHtml).not.toContain("checking…");
      }, { timeout: 5_000, interval: 50 });
      expect(afterHtml).toContain("unavailable-10");
      expect(await up.stop()).toBe(0);
    });

    test("console answers before a slow/unavailable implicit CWD probe finishes when saved projects exist", async ({ onTestFinished }) => {
      const [p15] = await freePorts(1);
      const cwdPath = process.cwd();
      let releaseCwd: () => void = () => {};
      const cwdHeld = new Promise<void>(done => { releaseCwd = done; });
      const gitRunner: CommandRunner = async (file, args, options) => {
        if (options?.cwd === cwdPath) {
          await cwdHeld;
          return { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false, notFound: false };
        }
        return execRun(file, [...args], { ...(options?.cwd === undefined ? {} : { cwd: options.cwd }), timeoutMs: 10_000 });
      };
      const up = startUp(p15, { gitRunner, inferProjectFromCwd: true });
      onTestFinished(async () => { releaseCwd(); await up.stop(); });

      // Console MUST bind and answer /healthz BEFORE the held implicit-CWD probe is released.
      const baseUrl = `http://127.0.0.1:${p15}`;
      await vi.waitFor(async () => {
        const res = await fetch(`${baseUrl}/healthz`);
        expect(res.status).toBe(200);
      }, { timeout: 4_000, interval: 50 });
      releaseCwd();
      await up.said(line => line.startsWith("{"));
      expect(await up.stop()).toBe(0);
    });
  });

  test("a project added from the command line or by the lead is in every console list at once, and removing it hides it", async ({ onTestFinished }) => {
    const [p7] = await freePorts(1);
    const made = (name: string): string => {
      const path = join(fx.base, name);
      execFileSync("mkdir", ["-p", path]);
      upGit(["init", "-q"], path);
      return realpathSync(path);
    };
    // Taskless, outside the folders this `up` was started with.
    const market = made("my-shop"), leadAdded = made("lead-added"), plain = join(fx.base, "plain-folder");
    execFileSync("mkdir", ["-p", plain]);

    let ready: () => void = () => {};
    const startup = new Promise<void>(resolve => { ready = resolve; });
    const adopted = new Map<string, () => void>(), released = new Map<string, () => void>();
    const when = (map: Map<string, () => void>, path: string) => new Promise<void>(resolve => map.set(path, resolve));
    const marketAdopted = when(adopted, market), leadAdopted = when(adopted, leadAdded), marketReleased = when(released, market);
    let finished = false;
    const running = runOperate("up", ["--repo", fx.repo, "--port", String(p7), "--json"], line => { fx.lines.push(line); ready(); }, {
      databaseFile: fx.db,
      openDatabase: file => {
        const store = openStore(file);
        // The durable events themselves: a watch starting on the project, and its lease let go.
        const startEpisode = store.startWatchEpisode.bind(store), releaseLease = store.releaseWatchLease.bind(store);
        store.startWatchEpisode = (episode, now) => { const result = startEpisode(episode, now); adopted.get(episode.repo)?.(); return result; };
        store.releaseWatchLease = (...args: Parameters<typeof releaseLease>) => { const result = releaseLease(...args); released.get(args[1])?.(); return result; };
        return store;
      },
    }).finally(() => { finished = true; });
    onTestFinished(async () => { if (!finished) process.emit("SIGINT"); await running; });
    const { main } = await import("./cli.js");
    const saved = { db: process.env["TOOLROLL_DB"], lead: process.env["TOOLROLL_LEAD_TOKEN"] };
    process.env["TOOLROLL_DB"] = fx.db;
    try {
      const stoppedEarly = running.then(code => { throw new Error(`up stopped early (exit ${code})`); });
      await Promise.race([startup, stoppedEarly]);
      const url = String(fx.envelope()["url"]), runnerName = String(fx.envelope()["runner"]);
      const [owner = "", password = ""] = readFileSync(String(fx.envelope()["passwordFile"]), "utf8").trim().split(" ");
      const signIn = async (name: string, secret: string) =>
        ((await fetch(new URL("/login", url), { method: "POST", body: new URLSearchParams({ name, token: secret }), redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0]!;
      const cookie = await signIn(owner, password);
      const read = async (path: string, who = cookie) => { const answer = await fetch(new URL(path, url), { headers: { cookie: who } }); return { status: answer.status, html: await answer.text() }; };
      // Before: the console refuses it, as on Oct 5.
      expect((await read(`/settings/tools?repo=${encodeURIComponent(market)}`)).status).toBe(403);

      // A plain folder is refused with words, and nothing is written.
      const said: string[] = [];
      expect(await main(["repos", "add", plain], line => said.push(line))).toBe(2);

      // The owner adds from the command line; the running console has it within the adoption.
      said.length = 0;
      expect(await main(["repos", "add", market], line => said.push(line))).toBe(0);
      await Promise.race([marketAdopted, stoppedEarly]);
      const tools = await read(`/settings/tools?repo=${encodeURIComponent(market)}`);
      expect(tools.status).toBe(200);
      expect(tools.html).toContain("my-shop");
      for (const page of ["/projects", "/settings/project", "/flows"]) expect((await read(page)).html, page).toContain("my-shop");
      expect((await read(`/settings/project?repo=${encodeURIComponent(market)}`)).status).toBe(200);

      // The lead adds with its token alone.
      const check = openStore(fx.db);
      try {
        process.env["TOOLROLL_LEAD_TOKEN"] = check.mintLeadCredential(owner, owner, new Date()).token;
        // Accounts limited to listed projects keep their own list.
        const robin = addApprover(check, "robin", new Date(), { name: owner, token: password });
        if (!robin.ok) throw new Error(`robin: ${robin.reason}`);
        expect(check.setAccountProjects("robin", [realpathSync(fx.repo)], owner, new Date())).toEqual({ ok: true });
        said.length = 0;
        expect(await main(["repos", "add", leadAdded], line => said.push(line))).toBe(0);
        delete process.env["TOOLROLL_LEAD_TOKEN"];
        await Promise.race([leadAdopted, stoppedEarly]);
        expect((await read(`/settings/tools?repo=${encodeURIComponent(leadAdded)}`)).status).toBe(200);
        expect(check.getRunner(runnerName)?.runner.repos).toEqual(expect.arrayContaining([market, leadAdded]));
        const added = check.actionLedger({ repos: null, instance: true }).filter(one => one.action === "project added");
        expect(added).toEqual(expect.arrayContaining([
          expect.objectContaining({ repo: market, actor: userInfo().username, detail: "from cli", source: "access" }),
          expect.objectContaining({ repo: leadAdded, actor: `lead for ${owner}`, detail: "from lead", source: "access" }),
        ]));
        const robinCookie = await signIn("robin", robin.token);
        expect((await read(`/settings/tools?repo=${encodeURIComponent(market)}`, robinCookie)).status).toBe(403);
        expect((await read("/projects", robinCookie)).html).not.toContain("my-shop");

        // Remove: gone from the lists and the builder, without a restart; its record stays in the ledger.
        said.length = 0;
        expect(await main(["repos", "remove", market], line => said.push(line))).toBe(0);
        await Promise.race([marketReleased, stoppedEarly]);
        expect((await read(`/settings/tools?repo=${encodeURIComponent(market)}`)).status).toBe(403);
        for (const page of ["/projects", "/settings/project", "/flows"]) expect((await read(page)).html, page).not.toContain("my-shop");
        expect(check.actionLedger({ repos: null, instance: true }).some(one => one.action === "project removed" && one.repo === market && one.detail === "from cli")).toBe(true);
      } finally {
        check.close();
      }
      expect(finished).toBe(false);
    } finally {
      process.env["TOOLROLL_DB"] = saved.db;
      if (saved.lead === undefined) delete process.env["TOOLROLL_LEAD_TOKEN"];
      else process.env["TOOLROLL_LEAD_TOKEN"] = saved.lead;
      if (!finished) process.emit("SIGINT");
      await running;
    }
    expect(await running).toBe(0);
  });
});
