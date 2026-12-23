import {
  chmodSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type LinkGroup, linkGroups } from "../../src/install/rules.ts";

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

const codexStubScriptLines = [
  "#!/bin/sh",
  'if [ "${1:-}" = "plugin" ] && [ "${2:-}" = "marketplace" ] && [ "${3:-}" = "list" ]; then',
  `  printf '{"marketplaces":[]}\\n'`,
  "  exit 0",
  "fi",
  'if [ "${1:-}" = "plugin" ] && [ "${2:-}" = "marketplace" ] && [ "${3:-}" = "add" ]; then',
  '  case "${4:-}" in',
  "    git@github.com:nathanvale/skills.git) name=nathanvale ;;",
  "    git@github.com:nathanvale/skills-private.git) name=nathanvale-private ;;",
  "    git@github.com:nathanvale/skills-vendored.git) name=nathanvale-vendored ;;",
  "    https://github.com/mattpocock/skills.git) name=mattpocock ;;",
  "    git@github.com:nathanvale/monash-plugins.git) name=monash-plugins ;;",
  "    *) name=unknown ;;",
  "  esac",
  `  printf '{"marketplaceName":"%s","installedRoot":"/private<CODEX_HOME>/.tmp/marketplaces/%s","alreadyAdded":false}\\n' "$name" "$name"`,
  "  exit 0",
  "fi",
  "exit 0",
] as const;

export function makeMiseAgentStubHelpers(): string {
  const quotedCodexLines = codexStubScriptLines
    .map((line) => quotePosixShell(line))
    .join(" \\\n      ");
  return `write_agent_cli_stub() {
  bin_name="$1"
  target_path="$2"
  ver="\${3:-}"
  if [ "$bin_name" = "codex" ]; then
    printf '%s\\n' \\
      ${quotedCodexLines} > "$target_path"
  elif [ -n "$ver" ]; then
    printf '#!/bin/sh\\nprintf "%s %s\\\\n" "%s" "%s"\\n' "$bin_name" "$ver" "$bin_name" "$ver" > "$target_path"
  else
    printf '#!/bin/sh\\nexit 0\\n' > "$target_path"
  fi
  chmod +x "$target_path"
}`;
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
  const fakeMiseInstallsRoot = join(root, "fake-mise-installs");
  const miseStub = `#!/bin/sh
printf 'mise %s\\n' "$*" >> "${logFile}"
if [ -n "\${STUB_MISE_FAIL:-}" ]; then
  exit 1
fi
installs_root="${fakeMiseInstallsRoot}"
tool_slug() {
  printf '%s' "$1" | tr ':/' '--'
}
tool_bin() {
  case "$1" in
    aqua:anthropics/claude-code) printf 'claude' ;;
    aqua:openai/codex) printf 'codex' ;;
    aqua:google-antigravity/antigravity-cli) printf 'agy' ;;
    *) printf '%s' "\${1##*/}" ;;
  esac
}
${makeMiseAgentStubHelpers()}
case "$*" in
  *-C*--json*)
    printf '{"bun":[{"version":"1.4.4","installed":true,"active":true}]}\\n'
    ;;
  *--json*)
    if [ -n "\${STUB_MISE_AGENT_CLIS_JSON:-}" ]; then
      printf '%s\\n' "$STUB_MISE_AGENT_CLIS_JSON"
      exit 0
    fi
    printf '{'
    first=1
    for tool in aqua:anthropics/claude-code aqua:openai/codex aqua:google-antigravity/antigravity-cli; do
      slug="$(tool_slug "$tool")"
      tool_dir="$installs_root/$slug"
      if [ "$first" = 0 ]; then
        printf ','
      fi
      first=0
      printf '"%s":[' "$tool"
      vfirst=1
      if [ -d "$tool_dir" ]; then
        for vdir in "$tool_dir"/*; do
          [ -d "$vdir" ] || continue
          ver="$(basename "$vdir")"
          if [ "$vfirst" = 0 ]; then
            printf ','
          fi
          vfirst=0
          printf '{"version":"%s","requested_version":"%s","installed":true,"active":true}' "$ver" "$ver"
        done
      fi
      printf ']'
    done
    printf '}\\n'
    ;;
  *"lock --global"*)
    if [ -n "\${MISE_GLOBAL_CONFIG_FILE:-}" ]; then
      lock_dir="$(dirname "$MISE_GLOBAL_CONFIG_FILE")"
      printf '# fake mise.lock\\n' > "$lock_dir/mise.lock"
    fi
    ;;
  "install "*)
    shift
    for spec in "$@"; do
      case "$spec" in
        aqua:*@*)
          tool="\${spec%@*}"
          ver="\${spec#*@}"
          slug="$(tool_slug "$tool")"
          bin_name="$(tool_bin "$tool")"
          target_dir="$installs_root/$slug/$ver"
          mkdir -p "$target_dir"
          write_agent_cli_stub "$bin_name" "$target_dir/$bin_name" "$ver"
          ;;
      esac
    done
    ;;
  "where "*)
    spec="\${2:-}"
    case "$spec" in
      aqua:*@*)
        tool="\${spec%@*}"
        ver="\${spec#*@}"
        slug="$(tool_slug "$tool")"
        target_dir="$installs_root/$slug/$ver"
        if [ -d "$target_dir" ]; then
          printf '%s\\n' "$target_dir"
          exit 0
        fi
        exit 1
        ;;
    esac
    exit 1
    ;;
esac
exit 0
`;
  const gitStub = `#!/bin/sh
printf 'git %s\\n' "$*" >> "${logFile}"
if [ -n "\${STUB_GIT_ENV_LOG:-}" ]; then
  env >> "$STUB_GIT_ENV_LOG"
fi
if [ "\${1:-}" = "clone" ] && [ -n "\${3:-}" ] && [ -n "\${STUB_GIT_FAIL_AFTER_MKDIR:-}" ]; then
  mkdir -p "$3/.git"
  exit "\${STUB_GIT_EXIT_CODE:-128}"
fi
if [ -n "\${STUB_GIT_FAIL:-}" ]; then
  exit "\${STUB_GIT_EXIT_CODE:-1}"
fi
if [ "\${1:-}" = "clone" ] && [ -n "\${3:-}" ]; then
  mkdir -p "$3"
  if [ -n "\${STUB_GIT_SEED_STARTUP:-}" ]; then
    printf '# cloned agent-home\\n' > "$3/startup.md"
  fi
fi
exit 0
`;
  const ghStub = `#!/bin/sh
printf 'gh %s\\n' "$*" >> "${logFile}"
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "status" ]; then
  if [ -n "\${STUB_GH_AUTH_OK:-}" ]; then
    exit 0
  fi
  exit 1
fi
if [ "\${1:-}" = "repo" ] && [ "\${2:-}" = "clone" ] && [ -n "\${4:-}" ] && [ -n "\${STUB_GH_FAIL_AFTER_MKDIR:-}" ]; then
  mkdir -p "$4/.git"
  exit "\${STUB_GH_EXIT_CODE:-1}"
fi
if [ -n "\${STUB_GH_FAIL:-}" ]; then
  exit "\${STUB_GH_EXIT_CODE:-1}"
fi
if [ "\${1:-}" = "repo" ] && [ "\${2:-}" = "clone" ] && [ -n "\${4:-}" ]; then
  mkdir -p "$4"
  if [ -n "\${STUB_GH_CLONE_FILE:-}" ]; then
    mkdir -p "$(dirname "$4/$STUB_GH_CLONE_FILE")"
    printf '#!/bin/sh\\n' > "$4/$STUB_GH_CLONE_FILE"
  fi
  if [ -n "\${STUB_GH_SEED_STARTUP:-}" ]; then
    printf '# cloned wiki-personal\\n' > "$4/startup.md"
  fi
fi
exit 0
`;
  writeFileSync(join(binDir, "brew"), brewStub);
  writeFileSync(join(binDir, "mise"), miseStub);
  writeFileSync(join(binDir, "git"), gitStub);
  writeFileSync(join(binDir, "gh"), ghStub);
  chmodSync(join(binDir, "brew"), 0o755);
  chmodSync(join(binDir, "mise"), 0o755);
  chmodSync(join(binDir, "git"), 0o755);
  chmodSync(join(binDir, "gh"), 0o755);

  return { binDir, logFile };
}

export function makeBunStubBin(
  root: string,
  logFile: string,
): { readonly binDir: string } {
  const binDir = join(root, "bun-stub-bin");
  mkdirSync(binDir, { recursive: true });
  const bunStub = `#!/bin/sh
printf 'bun %s\\n' "$*" >> "${logFile}"
if [ "\${1:-}" != "install" ]; then
  exit 0
fi
if [ -n "\${STUB_BUN_INSTALL_FAIL:-}" ]; then
  exit 1
fi
while [ $# -gt 0 ]; do
  if [ "$1" = "--cwd" ] && [ -n "\${2:-}" ]; then
    mkdir -p "$2/node_modules"
  fi
  shift
done
exit 0
`;
  writeFileSync(join(binDir, "bun"), bunStub);
  chmodSync(join(binDir, "bun"), 0o755);
  return { binDir };
}

const installRunSystemCommands = [
  "basename",
  "chmod",
  "dirname",
  "env",
  "mkdir",
  "sleep",
  "tr",
] as const;

export function makeSystemCommandBin(
  root: string,
  names: readonly string[] = installRunSystemCommands,
  hostPath: string = process.env.PATH ?? "",
): { readonly binDir: string } {
  const binDir = join(root, "system-command-bin");
  mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const hostCommand = Bun.which(name, { PATH: hostPath });
    if (hostCommand === null) {
      throw new Error(`system command ${name} is not on PATH ${hostPath}`);
    }
    symlinkSync(hostCommand, join(binDir, name));
  }
  return { binDir };
}

export function readStubCalls(logFile: string): string[] {
  const raw = readFileSync(logFile, "utf8").trim();
  return raw === "" ? [] : raw.split("\n");
}

export function runSetupCli(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): CliRun {
  return runSetupScript([cliPath, ...argv], env);
}

export function runSetupScript(
  scriptArgv: readonly string[],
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
  if (!Object.hasOwn(env, "CODEX_HOME")) {
    delete spawnEnv.CODEX_HOME;
  }
  const child = Bun.spawnSync([process.execPath, "run", ...scriptArgv], {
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
  const setupPointer = join(home, "code", "setup", "pointer");
  const agentHome = join(home, "code", "agent-home");
  const wikiPersonal = join(home, "code", "wiki-personal");
  mkdirSync(setupPointer, { recursive: true });
  mkdirSync(agentHome, { recursive: true });
  mkdirSync(wikiPersonal, { recursive: true });
  writeFileSync(
    join(setupPointer, "global.md"),
    "# Personal Agent Instructions\n",
  );
  writeFileSync(join(agentHome, "startup.md"), "# agent-home startup\n");
  writeFileSync(join(wikiPersonal, "startup.md"), "# wiki-personal startup\n");
}

export function seedAppRepoCommands(home: string): void {
  const hyperflowBin = join(home, "code", "hyperflow", "bin");
  mkdirSync(hyperflowBin, { recursive: true });
  writeFileSync(join(hyperflowBin, "hyperflow"), "#!/bin/sh\n");
}

export function writeDoneLayerCutoverLedger(
  stateHome: string,
  home: string,
  groups: readonly LinkGroup[] = linkGroups,
): void {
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
  for (const group of groups) {
    const ledgerDir = join(
      stateHome,
      "setup",
      "migration",
      `layer-cutover-${group}-fixture`,
    );
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(join(ledgerDir, "ledger.jsonl"), `${JSON.stringify(row)}\n`, {
      mode: 0o600,
    });
  }
}
