import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");
const entry = join(repoRoot, "bin", "hyperflow");

const recordingStub = [
  "#!/bin/sh",
  'printf "%s\\n" "$*" >> "$HYPERFLOW_STUB_RECORD"',
  "",
].join("\n");

describe("bin/hyperflow", () => {
  test("bin/hyperflow 3 runs the hyperflow repository's command as slot focus 3", () => {
    const root = testFolder("bin-hyperflow-");
    try {
      const home = join(root, "home");
      const stubFolder = join(home, "code", "hyperflow", "bin");
      const record = join(root, "record.txt");
      mkdirSync(stubFolder, { recursive: true });
      writeFileSync(join(stubFolder, "hyperflow"), recordingStub, {
        mode: 0o755,
      });
      writeFileSync(record, "");

      const run = Bun.spawnSync([entry, "3"], {
        env: {
          HOME: home,
          PATH: process.env.PATH,
          HYPERFLOW_STUB_RECORD: record,
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect({
        exitCode: run.exitCode,
        stderr: run.stderr.toString(),
        record: readFileSync(record, "utf8"),
      }).toEqual({ exitCode: 0, stderr: "", record: "slot focus 3\n" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
