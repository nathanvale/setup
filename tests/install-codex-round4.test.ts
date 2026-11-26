import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type CodexStubConfig,
  installCodexStub,
} from "./support/codex-stub-fixture.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const sessionScriptPath = join(
  import.meta.dir,
  "..",
  "scripts",
  "codex-app-server-session.ts",
);

function makeRound4Harness(root: string, stubConfig: CodexStubConfig) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir } = makeInstallStubBin(root);
  const { codexLogFile, codexFixtureFile } = installCodexStub(
    root,
    binDir,
    stubConfig,
  );
  const env = {
    HOME: home,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: stateHome,
    PATH: `${binDir}:/usr/bin:/bin`,
    CODEX_STUB_LOG: codexLogFile,
    CODEX_STUB_FIXTURE: codexFixtureFile,
  };
  return { home, stateHome, codexHome, binDir, env };
}

function isProcessGroupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (
      error instanceof Error &&
      Object.hasOwn(error, "code") &&
      Reflect.get(error, "code") === "ESRCH"
    );
  }
}

describe("Codex round 4 fixes: live session with codex app-server", () => {
  test("closed-stdin batch sent straight to the stub produces no response, matching real Codex 0.171.0", () => {
    const root = testFolder("codex-r4-closed-stdin-");
    try {
      const { binDir, codexHome, env } = makeRound4Harness(root, {
        hooks: [],
        plugins: {},
      });
      const payload = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "setup", version: "0" } },
        },
        { jsonrpc: "2.0", method: "initialized" },
        { jsonrpc: "2.0", id: 2, method: "config/read", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "hooks/list",
          params: { cwds: [codexHome] },
        },
      ]
        .map((msg) => JSON.stringify(msg))
        .join("\n");

      const direct = Bun.spawnSync([join(binDir, "codex"), "app-server"], {
        env,
        stdin: new TextEncoder().encode(`${payload}\n`),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      });
      expect(direct.exitCode).toBe(0);
      expect(direct.stdout.toString().trim()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("session helper holds stdin open and returns each response line in order", () => {
    const root = testFolder("codex-r4-live-session-");
    try {
      const { binDir, codexHome, env } = makeRound4Harness(root, {
        hooks: [],
        plugins: {},
      });
      const requests = [
        { jsonrpc: "2.0", id: 2, method: "config/read", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "hooks/list",
          params: { cwds: [codexHome] },
        },
      ]
        .map((msg) => JSON.stringify(msg))
        .join("\n");

      const ran = Bun.spawnSync(
        [
          process.execPath,
          sessionScriptPath,
          join(binDir, "codex"),
          "app-server",
        ],
        {
          env,
          stdin: new TextEncoder().encode(`${requests}\n`),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      expect({ exitCode: ran.exitCode, stderr: ran.stderr.toString() }).toEqual(
        {
          exitCode: 0,
          stderr: "",
        },
      );
      const ids = ran.stdout
        .toString()
        .trim()
        .split("\n")
        .map((line) => {
          const parsed: unknown = JSON.parse(line);
          const id: unknown =
            typeof parsed === "object" && parsed !== null
              ? Reflect.get(parsed, "id")
              : undefined;
          return id;
        });
      expect(ids).toEqual([1, 2, 3]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("hanging request makes the session helper time out, name the request, and leave no process in its process group", async () => {
    const root = testFolder("codex-r4-timeout-reap-");
    try {
      const { binDir, codexHome, env } = makeRound4Harness(root, {
        hooks: [],
        plugins: {},
        hangOnMethod: "hooks/list",
      });
      const requests = [
        { jsonrpc: "2.0", id: 2, method: "config/read", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "hooks/list",
          params: { cwds: [codexHome] },
        },
      ]
        .map((msg) => JSON.stringify(msg))
        .join("\n");

      const child = Bun.spawn(
        [
          process.execPath,
          sessionScriptPath,
          "--request-timeout-ms",
          "1000",
          "--overall-timeout-ms",
          "5000",
          join(binDir, "codex"),
          "app-server",
        ],
        {
          detached: true,
          env,
          stdin: new TextEncoder().encode(`${requests}\n`),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const pgid = child.pid;
      const [exitCode, stderrText] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);

      expect(exitCode).not.toBe(0);
      expect(stderrText).toContain("hooks/list");
      expect(stderrText.toLowerCase()).toContain("timed out");
      expect(isProcessGroupGone(pgid)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("early server exit during a request names the request through setup check", () => {
    const root = testFolder("codex-r4-early-exit-");
    try {
      const { env } = makeRound4Harness(root, {
        hooks: [],
        plugins: {},
        exitEarlyOnMethod: "config/read",
      });
      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.stdout).toContain("config/read");
      expect(checked.stdout).toContain("exited early");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
