import { expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildIsolatedCliEnv } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const cli = join(import.meta.dir, "../src/cli.ts");

test("status reports that the command-line tool runs, from any folder", () => {
  const elsewhere = testFolder("cli-");
  try {
    const home = join(elsewhere, "home");
    mkdirSync(home, { recursive: true });
    const child = Bun.spawnSync(
      [process.execPath, "run", cli, "status", "--json"],
      {
        cwd: elsewhere,
        env: buildIsolatedCliEnv({ HOME: home }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect({
      exitCode: child.exitCode,
      stderr: child.stderr.toString(),
    }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(child.stdout.toString())).toMatchObject({
      result: {
        commandIdentity: "setup.status",
        causeCode: "SUCCESS_UNCHANGED",
        data: { ready: true },
      },
    });
  } finally {
    rmSync(elsewhere, { recursive: true });
  }
});
