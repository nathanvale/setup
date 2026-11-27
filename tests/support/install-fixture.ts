import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(repoRoot, "src/cli.ts");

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
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...env,
  };
  if (!Object.hasOwn(env, "XDG_DATA_HOME")) {
    delete spawnEnv.XDG_DATA_HOME;
  }
  const child = Bun.spawnSync([process.execPath, "run", cliPath, ...argv], {
    cwd: repoRoot,
    env: spawnEnv,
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

export function seedResultsOf(parsed: unknown): readonly unknown[] {
  const result: unknown = Reflect.get(Object(parsed), "result");
  const data: unknown = Reflect.get(Object(result), "data");
  const seeds: unknown = Reflect.get(Object(data), "seeds");
  return Array.isArray(seeds) ? seeds : [];
}

export function seedPointerTargets(home: string): void {
  const agentHome = join(home, "code", "agent-home");
  const wikiPersonal = join(home, "code", "wiki-personal");
  mkdirSync(agentHome, { recursive: true });
  mkdirSync(wikiPersonal, { recursive: true });
  writeFileSync(join(agentHome, "startup.md"), "# agent-home startup\n");
  writeFileSync(join(wikiPersonal, "startup.md"), "# wiki-personal startup\n");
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
