import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { insideFolder } from "../../scripts/test-run.ts";
import { installCodexStub } from "./codex-stub-fixture.ts";
import { testRootFolder } from "./test-folder.ts";

const repoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(repoRoot, "src/cli.ts");

const isolatedEnvKeys = [
  "HOME",
  "CODEX_HOME",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;

function resolveDeepestExistingPath(targetPath: string): string {
  const absolute = resolve(targetPath);
  const tail: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const real = realpathSync.native(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(current.slice(parent.length).replace(/^\/+/, ""));
      current = parent;
    }
  }
}

function resolveAllowedTestRoot(): string {
  return testRootFolder();
}

function assertPathInsideTestRoot(
  targetPath: string,
  label: string,
  allowedRoot: string,
): void {
  if (!isAbsolute(targetPath)) {
    throw new Error(
      `Refused test CLI run: ${label} (${targetPath}) must be absolute and inside ${allowedRoot}.`,
    );
  }
  const resolved = resolveDeepestExistingPath(targetPath);
  if (!insideFolder(resolved, allowedRoot)) {
    throw new Error(
      `Refused test CLI run: ${label} (${resolved}) is outside the test temp root (${allowedRoot}).`,
    );
  }
}

export function buildIsolatedCliEnv(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const allowedRoot = resolveAllowedTestRoot();
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      base[key] = value;
    }
  }
  for (const key of isolatedEnvKeys) {
    delete base[key];
  }
  const home = env.HOME;
  if (typeof home !== "string" || home.length === 0) {
    throw new Error(
      "Refused test CLI run: HOME must be bound inside a test temp folder.",
    );
  }
  const merged: Record<string, string> = {
    ...base,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...env,
    HOME: home,
    CODEX_HOME: env.CODEX_HOME ?? join(home, ".codex"),
    XDG_STATE_HOME: env.XDG_STATE_HOME ?? join(home, ".local", "state"),
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME ?? join(home, ".config"),
    XDG_DATA_HOME: env.XDG_DATA_HOME ?? join(home, ".local", "share"),
    XDG_CACHE_HOME: env.XDG_CACHE_HOME ?? join(home, ".cache"),
  };
  assertIsolatedEnvInsideTestRoot(merged, allowedRoot);
  return merged;
}

function assertIsolatedEnvInsideTestRoot(
  merged: Readonly<Record<string, string>>,
  allowedRoot: string,
): void {
  for (const key of isolatedEnvKeys) {
    const value = merged[key];
    if (value === undefined) continue;
    if (key === "XDG_DATA_HOME" && !isAbsolute(value)) continue;
    assertPathInsideTestRoot(value, key, allowedRoot);
  }
}

export type CliRun = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
};

type InstallStubOptions = {
  readonly brewStdout?: string;
  readonly brewStderr?: string;
  readonly brewSleepSeconds?: number;
};

function quotePosixShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function makeInstallStubBin(
  root: string,
  options: InstallStubOptions = {},
): {
  readonly binDir: string;
  readonly logFile: string;
} {
  const binDir = join(root, "stub-bin");
  const logFile = join(root, "stub-calls.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logFile, "");

  const fixedStdoutLine =
    options.brewStdout === undefined
      ? ""
      : `printf '%s\\n' ${quotePosixShell(options.brewStdout)}\n`;
  const fixedStderrLine =
    options.brewStderr === undefined
      ? ""
      : `printf '%s\\n' ${quotePosixShell(options.brewStderr)} >&2\n`;
  const fixedSleepLine =
    options.brewSleepSeconds === undefined
      ? ""
      : `sleep ${String(options.brewSleepSeconds)}\n`;

  const brewStub = `#!/bin/sh
printf 'brew %s\\n' "$*" >> "${logFile}"
${fixedStdoutLine}${fixedStderrLine}${fixedSleepLine}if [ -n "\${STUB_BREW_STDOUT:-}" ]; then
  printf '%s\\n' "$STUB_BREW_STDOUT"
fi
if [ -n "\${STUB_BREW_STDERR:-}" ]; then
  printf '%s\\n' "$STUB_BREW_STDERR" >&2
fi
if [ -n "\${STUB_BREW_SLEEP:-}" ]; then
  sleep "$STUB_BREW_SLEEP"
fi
if [ -n "\${STUB_BREW_FAIL:-}" ]; then
  exit 1
fi
exit 0
`;
  const miseStub = `#!/bin/sh
printf 'mise %s\\n' "$*" >> "${logFile}"
if [ -n "\${STUB_MISE_FAIL:-}" ]; then
  exit 1
fi
case "$*" in
  *--json*)
    printf '{"bun":[{"version":"1.4.4","installed":true,"active":true}]}\\n'
    ;;
esac
exit 0
`;
  writeFileSync(join(binDir, "brew"), brewStub);
  writeFileSync(join(binDir, "mise"), miseStub);
  chmodSync(join(binDir, "brew"), 0o755);
  chmodSync(join(binDir, "mise"), 0o755);
  installCodexStub(root, binDir, { hooks: [], plugins: {} });

  return { binDir, logFile };
}

export function readStubCalls(logFile: string): string[] {
  const raw = readFileSync(logFile, "utf8").trim();
  return raw === "" ? [] : raw.split("\n");
}

export function runSetupCli(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): CliRun {
  const child = Bun.spawnSync([process.execPath, "run", cliPath, ...argv], {
    cwd: repoRoot,
    env: buildIsolatedCliEnv(env),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const stdout = child.stdout.toString();
  const parsed: unknown = stdout.trim().startsWith("{")
    ? JSON.parse(stdout)
    : null;
  return {
    exitCode: child.exitCode,
    stdout,
    stderr: child.stderr.toString(),
    parsed,
  };
}

export function writeDoneLayerCutoverLedger(
  stateHome: string,
  home: string,
): void {
  const ledgerDir = join(
    stateHome,
    "setup",
    "migration",
    "layer-cutover-fixture",
  );
  mkdirSync(ledgerDir, { recursive: true });
  const row = {
    step: "layer-cutover",
    action: "link",
    destination: join(home, ".zshrc"),
    before: {
      kind: "symlink",
      linkTarget: join(home, "code", "dotfiles", ".zshrc"),
      mode: 0o777,
      owner: "0:0",
      inode: "1",
      size: "0",
      loaded: false,
    },
    after: {
      kind: "symlink",
      linkTarget: join(repoRoot, ".zshrc"),
      mode: 0o777,
      owner: "0:0",
      inode: "2",
      size: "0",
      loaded: false,
    },
    state: "done",
  };
  writeFileSync(join(ledgerDir, "ledger.jsonl"), `${JSON.stringify(row)}\n`, {
    mode: 0o600,
  });
}
