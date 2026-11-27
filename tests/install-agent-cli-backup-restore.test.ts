import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  makeInstallStubBin,
  runSetupCli,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

describe("agent CLI backup and restore", () => {
  test.each(["claude", "codex", "agy"])(
    "setup install --profile shell --backup followed by setup restore puts back regular ~/.zprofile and ~/.local/bin/%s byte for byte",
    (binary) => {
      const root = testFolder(`install-restore-${binary}-`);
      try {
        const home = join(root, "home");
        const stateHome = join(root, "state");
        mkdirSync(join(home, ".local", "bin"), { recursive: true });
        mkdirSync(stateHome, { recursive: true });
        seedPointerTargets(home);
        const { binDir } = makeInstallStubBin(root);
        const env = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          PATH: `${binDir}:/usr/bin:/bin`,
        };

        const zprofileDest = join(home, ".zprofile");
        const zprofileBytes = Buffer.from(
          `# original zprofile for ${binary}\nexport ORIGINAL_${binary.toUpperCase()}=1\n`,
        );
        writeFileSync(zprofileDest, zprofileBytes);

        const cliDest = join(home, ".local", "bin", binary);
        const cliBytes = Buffer.from(`#!/bin/sh\necho original-${binary}\n`);
        writeFileSync(cliDest, cliBytes);
        chmodSync(cliDest, 0o755);

        const installed = runSetupCli(
          ["install", "--profile", "shell", "--backup", "--json"],
          env,
        );
        expect({
          exitCode: installed.exitCode,
          stderr: installed.stderr,
        }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        expect(lstatSync(zprofileDest).isSymbolicLink()).toBe(true);
        expect(lstatSync(cliDest).isSymbolicLink()).toBe(true);

        const restored = runSetupCli(["restore", "--json"], env);
        expect({
          exitCode: restored.exitCode,
          stderr: restored.stderr,
        }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        expect(lstatSync(zprofileDest).isFile()).toBe(true);
        expect(lstatSync(zprofileDest).isSymbolicLink()).toBe(false);
        expect(readFileSync(zprofileDest).equals(zprofileBytes)).toBe(true);
        expect(lstatSync(cliDest).isFile()).toBe(true);
        expect(lstatSync(cliDest).isSymbolicLink()).toBe(false);
        expect(readFileSync(cliDest).equals(cliBytes)).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
