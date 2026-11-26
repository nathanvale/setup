import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { seedPublishPauseWorkerPath } from "./support/seed-publish-pause-worker.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function makeFixtureEnv(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir } = makeInstallStubBin(root);
  return {
    home,
    stateHome,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

async function waitForReadyLine(
  stream: ReadableStream<Uint8Array>,
): Promise<{ readonly readyLine: string; readonly rest: Promise<string> }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value, { stream: true });
  }
  const newlineIndex = seen.indexOf("\n");
  const readyLine = newlineIndex === -1 ? seen : seen.slice(0, newlineIndex);
  const trailing = newlineIndex === -1 ? "" : seen.slice(newlineIndex + 1);
  const rest = (async () => {
    let output = trailing;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      output += decoder.decode(chunk.value, { stream: true });
    }
    output += decoder.decode();
    reader.releaseLock();
    return output;
  })();
  return { readyLine, rest };
}

function spawnPausedInstall(env: Readonly<Record<string, string>>) {
  return Bun.spawn([process.execPath, "run", seedPublishPauseWorkerPath], {
    env: {
      ...process.env,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("seed staging and publish safety (MAG-227 round 2)", () => {
  test("leaves an unrelated ~/Documents/superwhisper.setup-tmp/unrelated.txt untouched during install", () => {
    const root = testFolder("seeds-unrelated-tmp-");
    try {
      const { home, env } = makeFixtureEnv(root);
      const unrelatedDir = join(home, "Documents", "superwhisper.setup-tmp");
      const unrelatedFile = join(unrelatedDir, "unrelated.txt");
      mkdirSync(unrelatedDir, { recursive: true });
      writeFileSync(unrelatedFile, "do not delete me\n", "utf8");

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      expect(existsSync(unrelatedFile)).toBe(true);
      expect(readFileSync(unrelatedFile, "utf8")).toBe("do not delete me\n");
      expect(
        existsSync(
          join(home, "Documents", "superwhisper", "settings", "settings.json"),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses and writes nothing through the link when ~/Documents is swapped for a symlink while paused", async () => {
    const root = testFolder("seeds-swap-link-");
    try {
      const { home, env } = makeFixtureEnv(root);
      const documentsPath = join(home, "Documents");
      const movedDocumentsPath = join(home, "Documents-relocated");
      const child = spawnPausedInstall(env);

      try {
        const { readyLine, rest } = await waitForReadyLine(child.stderr);
        expect(readyLine.startsWith("READY ")).toBe(true);

        renameSync(documentsPath, movedDocumentsPath);
        symlinkSync(movedDocumentsPath, documentsPath);

        await child.stdin.end();
        const [exitCode, stderrRest] = await Promise.all([child.exited, rest]);

        expect(exitCode).not.toBe(0);
        expect(lstatSync(documentsPath).isSymbolicLink()).toBe(true);
        expect(existsSync(join(movedDocumentsPath, "superwhisper"))).toBe(
          false,
        );
        expect(stderrRest.length).toBeGreaterThanOrEqual(0);
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("never replaces an empty ~/Documents/superwhisper (mode 0700) created while paused", async () => {
    const root = testFolder("seeds-race-empty-dir-");
    try {
      const { home, env } = makeFixtureEnv(root);
      const destDir = join(home, "Documents", "superwhisper");
      const child = spawnPausedInstall(env);

      try {
        const { readyLine, rest } = await waitForReadyLine(child.stderr);
        expect(readyLine.startsWith("READY ")).toBe(true);
        const stagingPath = readyLine.slice("READY ".length);

        mkdirSync(destDir, { mode: 0o700 });
        chmodSync(destDir, 0o700);

        await child.stdin.end();
        const [exitCode, stdoutText] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          rest,
        ]);

        const destStat = lstatSync(destDir);
        expect(destStat.isDirectory()).toBe(true);
        expect(destStat.mode & 0o777).toBe(0o700);
        expect(readdirSync(destDir)).toEqual([]);
        expect(existsSync(stagingPath)).toBe(false);

        if (exitCode === 0) {
          const parsed: unknown = JSON.parse(stdoutText);
          expect(parsed).toMatchObject({
            result: {
              commandIdentity: "setup.install",
              data: {
                seeds: [
                  {
                    destination: "~/Documents/superwhisper",
                    source: "config/superwhisper",
                    status: "present",
                    changed: false,
                  },
                ],
              },
            },
          });
        }
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("recovers cleanly after SIGKILL mid-copy: check reports missing meanwhile and next install completes without visible stale staging", async () => {
    const root = testFolder("seeds-sigkill-recovery-");
    try {
      const { home, env } = makeFixtureEnv(root);
      const documentsPath = join(home, "Documents");
      const child = spawnPausedInstall(env);

      try {
        const { readyLine } = await waitForReadyLine(child.stderr);
        expect(readyLine.startsWith("READY ")).toBe(true);
        child.kill("SIGKILL");
        await child.exited;
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }

      const checkedDuring = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checkedDuring.exitCode).not.toBe(0);
      expect(checkedDuring.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.check",
          data: {
            seeds: [
              {
                destination: "~/Documents/superwhisper",
                source: "config/superwhisper",
                status: "missing",
              },
            ],
          },
        },
      });

      const visibleEntriesBeforeRetry = readdirSync(documentsPath).filter(
        (name) => !name.startsWith("."),
      );
      expect(visibleEntriesBeforeRetry).toEqual([]);

      const retried = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: retried.exitCode, stderr: retried.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(retried.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            seeds: [
              {
                destination: "~/Documents/superwhisper",
                source: "config/superwhisper",
                status: "created",
                changed: true,
              },
            ],
          },
        },
      });

      const visibleEntriesAfterRetry = readdirSync(documentsPath).filter(
        (name) => !name.startsWith("."),
      );
      expect(visibleEntriesAfterRetry).toEqual(["superwhisper"]);
      expect(
        existsSync(
          join(documentsPath, "superwhisper", "settings", "settings.json"),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
