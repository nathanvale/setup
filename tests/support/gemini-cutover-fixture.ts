import { expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { captureFingerprint, compareFingerprints } from "./fingerprint.ts";
import { type CliRun, runSetupCli } from "./install-fixture.ts";
import { migrationApplyPauseWorkerPath } from "./migration-apply-pause-worker.ts";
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

async function readStream(
  reader: {
    read: () => Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  },
  stopAt: string | null,
): Promise<string> {
  const decoder = new TextDecoder();
  let seen = "";
  while (stopAt === null || !seen.includes(stopAt)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value, { stream: true });
  }
  return seen;
}

export async function runApplyPausedAt(
  mode: string,
  fixture: ReturnType<typeof makeFixture>,
  whilePaused: (ledgerDir: string) => void,
): Promise<{ readonly output: string; readonly ledgerDir: string }> {
  const migrationDir = join(fixture.stateHome, "setup", "migration");
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      migrationApplyPauseWorkerPath,
      mode,
      "gemini-cutover",
    ],
    {
      env: {
        ...process.env,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        ...fixture.env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const reader = child.stdout.getReader();
  try {
    expect(await readStream(reader, "READY\n")).toContain("READY\n");
    const ledgerName = readdirSync(migrationDir).find((name) =>
      name.startsWith("gemini-cutover-"),
    );
    const ledgerDir = join(migrationDir, ledgerName ?? "missing");
    whilePaused(ledgerDir);
    await child.stdin.end();
    const output = await readStream(reader, null);
    await child.exited;
    return { output, ledgerDir };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

export function readLedgerRowStates(ledgerDir: string): readonly string[] {
  const text = readFileSync(join(ledgerDir, "ledger.jsonl"), "utf8").trimEnd();
  return text.split("\n").map((line) => {
    const parsed: unknown = JSON.parse(line);
    const state: unknown = Reflect.get(Object(parsed), "state");
    return typeof state === "string" ? state : "";
  });
}

export function findGeminiLedgerDir(stateHome: string): string {
  const migrationDir = join(stateHome, "setup", "migration");
  const ledgerName = readdirSync(migrationDir).find((name) =>
    name.startsWith("gemini-cutover-"),
  );
  if (ledgerName === undefined) {
    throw new Error("Expected gemini-cutover ledger");
  }
  return join(migrationDir, ledgerName);
}

export function setLedgerRowState(
  ledgerPath: string,
  rowIndex: number,
  state: string,
): void {
  const lines = readFileSync(ledgerPath, "utf8")
    .trimEnd()
    .split("\n")
    .map((line, index) => {
      if (index !== rowIndex) return line;
      const parsed: unknown = JSON.parse(line);
      return JSON.stringify({ ...Object(parsed), state });
    });
  writeFileSync(ledgerPath, `${lines.join("\n")}\n`);
}
