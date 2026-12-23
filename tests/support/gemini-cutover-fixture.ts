import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { captureFingerprint, compareFingerprints } from "./fingerprint.ts";
import { type CliRun, runSetupCli } from "./install-fixture.ts";
import { makeFixtureEnv, repoRoot } from "./pointer-fixture.ts";

export const expectedBlock = [
  "<!-- setup:instructions -->",
  "# Personal instruction pointer",
  "",
  "Before any task, read and follow `$HOME/code/setup/pointer/global.md`. If that",
  "file is missing or unreadable, stop and report its exact path.",
  "<!-- /setup:instructions -->",
  "",
].join("\n");

export const context7Text = [
  "<!-- context7 -->",
  "Use Context7 to fetch current library documentation before answering.",
  "<!-- context7 -->",
  "",
].join("\n");

export const herdrHooksText = `{
    "herdr": {
        "SessionStart": [
            { "type": "command", "command": "bash herdr-agent-state.sh session" }
        ]
    }
}
`;

export const ownedKeyNames = [
  "git-safety",
  "delete-safety",
  "disk-hygiene",
] as const;

export function makeFixture(root: string) {
  const { home, stateHome, env } = makeFixtureEnv(root);
  const geminiPath = join(home, ".gemini", "GEMINI.md");
  const hooksPath = join(home, ".gemini", "config", "hooks.json");
  return { home, stateHome, env, geminiPath, hooksPath };
}

export function writeFixtureFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function manifestOwnedValues(): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(
    readFileSync(join(repoRoot, "owned-key", "gemini-hooks.json"), "utf8"),
  );
  const keys: unknown = Reflect.get(Object(parsed), "keys");
  return Object.fromEntries(
    ownedKeyNames.map((name) => [name, Reflect.get(Object(keys), `/${name}`)]),
  );
}

export function runReadOnly(
  argv: readonly string[],
  fixture: ReturnType<typeof makeFixture>,
): CliRun {
  const beforeHome = captureFingerprint(fixture.home);
  const beforeState = captureFingerprint(fixture.stateHome);
  const ran = runSetupCli(argv, fixture.env);
  expect(
    compareFingerprints(beforeHome, captureFingerprint(fixture.home))
      .differences,
  ).toEqual([]);
  expect(
    compareFingerprints(beforeState, captureFingerprint(fixture.stateHome))
      .differences,
  ).toEqual([]);
  return ran;
}

export function expectOk(ran: CliRun): void {
  expect({ exitCode: ran.exitCode, stderr: ran.stderr }).toEqual({
    exitCode: 0,
    stderr: "",
  });
}
