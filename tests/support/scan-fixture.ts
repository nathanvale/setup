import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../../src/commands.ts";
import { testFolder } from "./test-folder.ts";

const repoRoot = join(import.meta.dir, "..", "..");

export type ScanFixture = {
  readonly root: string;
  readonly home: string;
  readonly stateHome: string;
  readonly binDir: string;
  readonly oldCheckout: string;
  readonly graveyard: string;
  readonly newRepo: string;
  readonly env: Readonly<Record<string, string>>;
};

export function createScanFixture(
  prefix: string,
  options?: {
    readonly crontabOutput?: string;
    readonly crontabScript?: string;
  },
): ScanFixture {
  const root = testFolder(prefix);
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const binDir = join(root, "bin");
  const oldCheckout = join(home, "code", "dotfiles");
  const graveyard = join(home, "code", "dotfiles-graveyard");
  const newRepo = join(home, "code", "setup");

  mkdirSync(join(oldCheckout, "bin"), { recursive: true });
  mkdirSync(join(newRepo, "bin"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".config"), { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(join(oldCheckout, "bin", "tool"), "x\n");
  writeFileSync(join(newRepo, "bin", "tool"), "x\n");
  writeFileSync(join(home, ".claude", "settings.json"), "{}\n");

  const crontabBody =
    options?.crontabScript !== undefined
      ? options.crontabScript
      : options?.crontabOutput === undefined
        ? "#!/bin/sh\nexit 0\n"
        : `#!/bin/sh\nprintf '%s\\n' '${options.crontabOutput.replaceAll("'", "'\\''")}'\nexit 0\n`;
  const crontabPath = join(binDir, "crontab");
  writeFileSync(crontabPath, crontabBody);
  chmodSync(crontabPath, 0o755);

  const env: Record<string, string> = {
    HOME: home,
    XDG_STATE_HOME: stateHome,
    PATH: `${binDir}:/usr/bin:/bin`,
  };

  return {
    root,
    home,
    stateHome,
    binDir,
    oldCheckout,
    graveyard,
    newRepo,
    env,
  };
}

export function readEnvelopeResult(parsed: unknown): {
  readonly commandIdentity: string;
  readonly causeCode: string;
  readonly exitCode: number;
  readonly transactionState: string;
  readonly effectClass: string;
  readonly repairAction: string | null;
  readonly effects: unknown;
  readonly data: unknown;
} {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected JSON envelope object.");
  }
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null) {
    throw new Error("Expected result object in envelope.");
  }
  const commandIdentity: unknown = Reflect.get(result, "commandIdentity");
  const causeCode: unknown = Reflect.get(result, "causeCode");
  const exitCode: unknown = Reflect.get(result, "exitCode");
  const transactionState: unknown = Reflect.get(result, "transactionState");
  const effectClass: unknown = Reflect.get(result, "effectClass");
  const repairAction: unknown = Reflect.get(result, "repairAction");
  const effects: unknown = Reflect.get(result, "effects");
  const data: unknown = Reflect.get(result, "data");
  if (
    typeof commandIdentity !== "string" ||
    typeof causeCode !== "string" ||
    typeof exitCode !== "number" ||
    typeof transactionState !== "string" ||
    typeof effectClass !== "string" ||
    (repairAction !== null && typeof repairAction !== "string")
  ) {
    throw new Error("Envelope result missing expected fields.");
  }
  return {
    commandIdentity,
    causeCode,
    exitCode,
    transactionState,
    effectClass,
    repairAction,
    effects,
    data,
  };
}

export function readLastScanLogFindings(stateHome: string): readonly {
  readonly kind: string;
  readonly path: string;
  readonly location: string | null;
}[] {
  const logPath = join(stateHome, "setup", "scan-log.jsonl");
  const lines = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
  const lastLine = lines[lines.length - 1];
  if (lastLine === undefined) {
    throw new Error("Expected at least one line in scan-log.jsonl.");
  }
  const parsed: unknown = JSON.parse(lastLine);
  return readFindings(parsed);
}

export function readFindings(data: unknown): readonly {
  readonly kind: string;
  readonly path: string;
  readonly location: string | null;
}[] {
  if (typeof data !== "object" || data === null) {
    throw new Error("Expected data object.");
  }
  const rawFindings: unknown = Reflect.get(data, "findings");
  if (!Array.isArray(rawFindings)) {
    throw new Error("Expected findings array.");
  }
  return rawFindings.map((item: unknown) => {
    if (typeof item !== "object" || item === null) {
      throw new Error("Expected finding object.");
    }
    const kind: unknown = Reflect.get(item, "kind");
    const pathValue: unknown = Reflect.get(item, "path");
    const location: unknown = Reflect.get(item, "location");
    if (
      typeof kind !== "string" ||
      typeof pathValue !== "string" ||
      (location !== null && typeof location !== "string")
    ) {
      throw new Error("Finding missing expected fields.");
    }
    return { kind, path: pathValue, location };
  });
}

export function writeScanLogEntries(
  stateHome: string,
  entries: readonly {
    readonly date: string;
    readonly clean: boolean;
    readonly findings: readonly unknown[];
  }[],
): string {
  const setupState = join(stateHome, "setup");
  mkdirSync(setupState, { recursive: true, mode: 0o700 });
  const logPath = join(setupState, "scan-log.jsonl");
  const content = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  writeFileSync(logPath, content, { mode: 0o600 });
  return logPath;
}

export async function runInProcessScan(
  fixture: ScanFixture,
  argv: readonly string[],
  fixedNow: Date,
) {
  const previousPath = process.env.PATH;
  process.env.PATH = fixture.env.PATH;
  try {
    const cli = setupCli({
      repoRoot,
      home: fixture.home,
      stateRoot: join(fixture.stateHome, "setup"),
      platform: process.platform,
      now: () => fixedNow,
    });
    const ran = await runInProcess(cli.contract, cli.setup)(argv);
    if (ran.kind !== "envelope") {
      throw new Error(`Expected envelope, got ${ran.kind}.`);
    }
    return ran.envelope.result;
  } finally {
    process.env.PATH = previousPath;
  }
}
