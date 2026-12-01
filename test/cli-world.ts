/**
 * One command-line world per test, shared by the suites that drive `runOperate`: a scratch folder holding a fresh
 * database file, and `run` that keeps what the command printed. `createCliWorld` registers its own hooks; `lines` is
 * a new array per test, emptied in place before each command.
 */
import { beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOperate } from "../src/operate.js";
import { T0 } from "./serve-kit.js";

type OperateOptions = NonNullable<Parameters<typeof runOperate>[3]>;

export type CliWorld = {
  dir: string;
  db: string;
  lines: string[];
  /** Run one command against the scratch database, at `now` (default the setup's, else serve-kit T0). */
  run(argv: string[], now?: Date): Promise<number>;
  out(): string;
  payload(): any;
};

export function createCliWorld(setup: { prefix?: string; now?: Date; options?: () => Partial<OperateOptions> } = {}): CliWorld {
  const cli: CliWorld = {
    dir: "",
    db: "",
    lines: [],
    run(argv, now = setup.now ?? T0) {
      const [command = "", ...rest] = argv;
      cli.lines.length = 0;
      return runOperate(command, rest, line => cli.lines.push(line), { databaseFile: cli.db, now, ...setup.options?.() });
    },
    out: () => cli.lines.join("\n"),
    payload: () => JSON.parse(cli.out()),
  };
  beforeEach(async () => {
    cli.dir = await mkdtemp(join(tmpdir(), setup.prefix ?? "so-cli-"));
    cli.db = join(cli.dir, "orders.db");
    cli.lines = [];
  });
  afterEach(async () => {
    await rm(cli.dir, { recursive: true, force: true });
  });
  return cli;
}

/** `approver add alex`, then claude/sonnet for build, plan and review under alex's credential (v24/v47: approvals
 * bind exact routing, so the install names its model once). Answers alex's token. */
export async function cliApprover(run: (argv: string[]) => Promise<number>, payload: () => any): Promise<string> {
  await run(["approver", "add", "alex", "--json"]);
  const token = payload().token as string;
  for (const phase of ["build", "plan", "review"]) await run(["config", "set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", token, "--json"]);
  return token;
}
