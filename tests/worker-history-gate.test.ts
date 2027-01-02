import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");
const launcher = join(
  repoRoot,
  "bin/worker-history-gate/worker-history-gate.sh",
);
const repair = "Repair: retry the spawn_agent call with fork_turns: none.";

type GateRun = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

function runGate(
  input: string,
  path = dirname(process.execPath),
  cwd = repoRoot,
): GateRun {
  const result = Bun.spawnSync(["/bin/sh", launcher], {
    cwd,
    env: { PATH: path },
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function spawnPayload(toolName: string, toolInput: object): string {
  return JSON.stringify({
    tool_name: toolName,
    tool_input: { task_name: "reader", ...toolInput },
  });
}

function expectRefusal(run: GateRun, cause: string): void {
  expect(run).toEqual({
    exitCode: 2,
    stdout: "",
    stderr: `Worker history gate refused the launch: ${cause} ${repair}\n`,
  });
}

describe("worker history gate", () => {
  for (const toolName of ["spawn_agent", "collaborationspawn_agent"]) {
    test(`allows ${toolName} with no inherited history`, () => {
      expect(runGate(spawnPayload(toolName, { fork_turns: "none" }))).toEqual({
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
    });

    test(`refuses ${toolName} when fork_turns is missing`, () => {
      expectRefusal(
        runGate(spawnPayload(toolName, {})),
        'fork_turns must be the explicit string "none".',
      );
    });

    for (const value of ["all", "2", 2, 0, -1, null, true, false, {}, []]) {
      test(`refuses ${toolName} with fork_turns ${JSON.stringify(value)}`, () => {
        expectRefusal(
          runGate(spawnPayload(toolName, { fork_turns: value })),
          'fork_turns must be the explicit string "none".',
        );
      });
    }
  }

  test("refuses input that is not JSON", () => {
    expectRefusal(runGate("{"), "Hook input is not valid JSON.");
  });

  test("refuses a payload without a tool name", () => {
    expectRefusal(runGate("{}"), "Hook input has no valid tool_name.");
  });

  test("refuses a payload without tool input", () => {
    expectRefusal(
      runGate(JSON.stringify({ tool_name: "spawn_agent" })),
      "Hook input has no valid tool_input object.",
    );
  });

  test("refuses when Bun is missing", () => {
    expectRefusal(
      runGate(
        spawnPayload("spawn_agent", { fork_turns: "none" }),
        testFolder("worker-history-gate-"),
      ),
      "Bun is unavailable.",
    );
  });

  test("refuses when Bun fails to run the gate", () => {
    const fakePath = testFolder("worker-history-gate-");
    const fakeBun = join(fakePath, "bun");
    writeFileSync(fakeBun, "#!/bin/sh\nexit 1\n");
    chmodSync(fakeBun, 0o755);
    expectRefusal(
      runGate(spawnPayload("spawn_agent", { fork_turns: "none" }), fakePath),
      "the parser runtime failed with exit 1.",
    );
  });

  test("ignores a bunfig.toml in the session folder", () => {
    const session = testFolder("worker-history-gate-session-");
    writeFileSync(join(session, "bunfig.toml"), 'preload = ["./quit.ts"]\n');
    writeFileSync(join(session, "quit.ts"), "process.exit(0);\n");
    expectRefusal(
      runGate(
        spawnPayload("spawn_agent", { fork_turns: "all" }),
        dirname(process.execPath),
        session,
      ),
      'fork_turns must be the explicit string "none".',
    );
  });

  test("leaves every other tool alone", () => {
    expect(
      runGate(JSON.stringify({ tool_name: "read_file", tool_input: {} })),
    ).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  for (const { title, linked, forkTurns, exitCode, causes } of [
    {
      title: "refuses inherited history",
      linked: true,
      forkTurns: "all",
      exitCode: 2,
      causes: ["fork_turns must be", "Repair: "],
    },
    {
      title: "allows a fresh worker",
      linked: true,
      forkTurns: "none",
      exitCode: 0,
      causes: [],
    },
    {
      title: "refuses when the setup checkout is missing",
      linked: false,
      forkTurns: "none",
      exitCode: 2,
      causes: ["worker-history-gate.sh is missing", "Repair: "],
    },
  ]) {
    test(`the command wired for Codex ${title}, with Bun only among the mise shims`, () => {
      const specs: unknown = JSON.parse(
        readFileSync(join(repoRoot, "owned-key/codex-hooks.json"), "utf8"),
      );
      const hooks: unknown = Reflect.get(Object(specs), "hooks");
      const wired = (Array.isArray(hooks) ? hooks : []).filter(
        (hook: unknown) =>
          Reflect.get(Object(hook), "matcher") ===
          "spawn_agent|collaborationspawn_agent",
      );
      expect(wired).toHaveLength(1);
      const command: unknown = Reflect.get(Object(wired[0]), "command");
      const home = testFolder("worker-history-gate-home-");
      mkdirSync(join(home, "code"));
      if (linked) symlinkSync(repoRoot, join(home, "code/setup"));
      const shims = join(home, ".local/share/mise/shims");
      mkdirSync(shims, { recursive: true });
      symlinkSync(process.execPath, join(shims, "bun"));
      const tools = testFolder("worker-history-gate-tools-");
      symlinkSync(Bun.which("bash") ?? "", join(tools, "bash"));
      const result = Bun.spawnSync(["/bin/sh", "-c", String(command)], {
        env: {
          HOME: home,
          PATH: tools,
        },
        stdin: new TextEncoder().encode(
          spawnPayload("spawn_agent", { fork_turns: forkTurns }),
        ),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(exitCode);
      for (const cause of causes) {
        expect(result.stderr.toString()).toContain(cause);
      }
    });
  }
});
