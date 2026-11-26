import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { git } from "./git-fixture.ts";
import { type CliRun, runSetupCli } from "./install-fixture.ts";
import { testFolder } from "./test-folder.ts";

export type ConfigSplitFixture = {
  readonly root: string;
  readonly home: string;
  readonly stateHome: string;
  readonly checkout: string;
  readonly checkoutConfig: string;
  readonly homeConfig: string;
  readonly env: Readonly<Record<string, string>>;
};

const trackedFiles: readonly string[] = [
  "config/agents/AGENTS.md",
  "config/agents/claude/context/vault.md",
  "config/agents/plugins/connectors/manifest.json",
  "config/bead-me-up-scotty/settings.json",
  "config/gh/config.yml",
  "config/ghostty/config",
  "config/git/config",
  "config/herdr/coordinator-instructions.txt",
  "config/homebrew/Brewfile",
  "config/hyperflow/config.json",
  "config/karabiner/karabiner.json",
  "config/superwhisper/settings.json",
  "config/tmux/tmux.conf",
];

type RuntimeFileSpec = {
  readonly rel: string;
  readonly mode: number;
};

const runtimeFiles: readonly RuntimeFileSpec[] = [
  { rel: "gh/hosts.yml", mode: 0o600 },
  { rel: "op/config", mode: 0o600 },
  { rel: "herdr/sessions/s1.json", mode: 0o644 },
  { rel: "herdr/session.json", mode: 0o644 },
  { rel: "karabiner/automatic_backups/k.json", mode: 0o644 },
  { rel: "skillshare/config.yaml", mode: 0o644 },
  {
    rel: "my-agent-dojo/agent-coordination/test-environments.json",
    mode: 0o600,
  },
  { rel: "agents/claude/rules/pstack-models.md", mode: 0o644 },
  { rel: "agents/plugins/connectors/bin/x", mode: 0o755 },
  { rel: "superwhisper/recordings/r.txt", mode: 0o644 },
  { rel: "gcloud/credentials.db", mode: 0o600 },
  { rel: "homebrew/trust.json.lock", mode: 0o644 },
  { rel: "hyperflow/workspaces.json", mode: 0o644 },
  { rel: "herdr-core/run/state", mode: 0o644 },
];

export function writeFixtureFile(
  fullPath: string,
  content: string,
  mode?: number,
): void {
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
  if (mode !== undefined) {
    chmodSync(fullPath, mode);
  }
}

export function createConfigSplitFixture(
  prefix = "setup-config-split-",
): ConfigSplitFixture {
  const root = testFolder(prefix);
  const home = join(root, "home");
  const stateHome = join(home, ".local", "state");
  const checkout = join(home, "code", "dotfiles");
  const checkoutConfig = join(checkout, "config");
  const homeConfig = join(home, ".config");

  mkdirSync(checkoutConfig, { recursive: true });
  mkdirSync(stateHome, { recursive: true });

  for (const rel of trackedFiles) {
    writeFixtureFile(join(checkout, rel), "synthetic\n");
  }
  symlinkSync("agents/claude/context", join(checkoutConfig, "context"));

  git(checkout, "init", "--quiet", "--initial-branch=main");
  git(checkout, "add", "--", "config");
  git(checkout, "commit", "--quiet", "-m", "base");

  mkdirSync(join(checkoutConfig, "op"), { recursive: true });
  chmodSync(join(checkoutConfig, "op"), 0o700);
  for (const spec of runtimeFiles) {
    writeFixtureFile(join(checkoutConfig, spec.rel), "SYNTHETIC\n", spec.mode);
  }
  symlinkSync("../agents/claude/context", join(checkoutConfig, "runtime-link"));
  symlinkSync(checkoutConfig, homeConfig);

  return {
    root,
    home,
    stateHome,
    checkout,
    checkoutConfig,
    homeConfig,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
    },
  };
}

export function runMigration(
  fixture: ConfigSplitFixture,
  subcommand: "plan" | "apply" | "revert",
): CliRun {
  return runSetupCli(
    ["migration", subcommand, "config-split", "--json"],
    fixture.env,
  );
}

export function findStepLedgerDir(
  stateHome: string,
  stepPrefix: string,
): string | null {
  const migrationDir = join(stateHome, "setup", "migration");
  if (!existsSync(migrationDir)) return null;
  const dirs = readdirSync(migrationDir)
    .filter((name) => name.startsWith(stepPrefix))
    .sort();
  const first = dirs[0];
  return first === undefined ? null : join(migrationDir, first);
}

export function findConfigSplitLedgerDir(stateHome: string): string | null {
  return findStepLedgerDir(stateHome, "config-split-");
}

export function readLedgerRows(ledgerDir: string): Record<string, unknown>[] {
  const raw = readFileSync(join(ledgerDir, "ledger.jsonl"), "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error("Expected ledger row object.");
      }
      return Object.fromEntries(Object.entries(parsed));
    });
}

export function createListeningUnixSocket(socketPath: string): Promise<{
  readonly close: () => Promise<void>;
}> {
  mkdirSync(dirname(socketPath), { recursive: true });
  return new Promise((resolvePromise, rejectPromise) => {
    const server: Server = createServer();
    server.once("error", rejectPromise);
    server.listen(socketPath, () => {
      resolvePromise({
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              if (existsSync(socketPath)) {
                rmSync(socketPath, { force: true });
              }
              done();
            });
          }),
      });
    });
  });
}

export function isSocketReachableAt(
  viaPath: string,
  actualPath: string,
): boolean {
  try {
    const viaStat = statSync(viaPath, { bigint: true });
    const actualStat = lstatSync(actualPath, { bigint: true });
    return (
      viaStat.isSocket() &&
      actualStat.isSocket() &&
      viaStat.dev === actualStat.dev &&
      viaStat.ino === actualStat.ino
    );
  } catch {
    return false;
  }
}

export function createFifo(fifoPath: string): void {
  mkdirSync(dirname(fifoPath), { recursive: true });
  const result = Bun.spawnSync(["mkfifo", fifoPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`mkfifo failed: ${result.stderr.toString()}`);
  }
}

export function fileModeOctal(path: string): number {
  return lstatSync(path).mode & 0o7777;
}
