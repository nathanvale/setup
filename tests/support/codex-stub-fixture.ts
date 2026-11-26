import {
  chmodSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type StubHookFixture = {
  readonly key: string;
  readonly sourcePath: string;
  readonly enabled: boolean;
  readonly currentHash: string;
};

export type StubPluginFixture =
  | {
      readonly ok: true;
      readonly sourceType: string;
      readonly sourcePath: string;
      readonly installedPath?: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type StubSwapLinkConfig = {
  readonly method: string;
  readonly linkPath: string;
  readonly targetPath: string;
};

export type CodexStubConfig = {
  readonly hooks: readonly StubHookFixture[];
  readonly plugins: Readonly<Record<string, StubPluginFixture>>;
  readonly hooksListError?: string;
  readonly configReadError?: string;
  readonly dropBatchWrite?: boolean;
  readonly swapLinkOnMethod?: StubSwapLinkConfig;
};

const stubServerScript = `import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const logFile = process.env.CODEX_STUB_LOG ?? "";
const fixtureFile = process.env.CODEX_STUB_FIXTURE ?? "";
const stubRoot = process.env.CODEX_STUB_ROOT ?? "";
const codexHome = process.env.CODEX_HOME || join(process.env.HOME || "", ".codex");
const configPath = join(codexHome, "config.toml");

function resolveDeepest(target) {
  const abs = resolve(target);
  const tail = [];
  for (let cur = abs; ; ) {
    try { return tail.length === 0 ? realpathSync.native(cur) : join(realpathSync.native(cur), ...tail.reverse()); }
    catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(cur.slice(parent.length).replace(/^\\/+/, ""));
      cur = parent;
    }
  }
}

if (!stubRoot || !isAbsolute(codexHome)) {
  process.stderr.write("Refused codex stub run: CODEX_HOME or CODEX_STUB_ROOT is invalid.\\n");
  process.exit(2);
}
const realStubRoot = realpathSync.native(stubRoot);
const resolvedCodexHome = resolveDeepest(codexHome);
const relCodex = relative(realStubRoot, resolvedCodexHome);
if (relCodex.startsWith("..") || isAbsolute(relCodex)) {
  process.stderr.write("Refused codex stub run: CODEX_HOME (" + resolvedCodexHome + ") is outside test root (" + realStubRoot + ").\\n");
  process.exit(2);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFixture() {
  if (!fixtureFile || !existsSync(fixtureFile)) {
    return { hooks: [], plugins: {} };
  }
  return JSON.parse(readFileSync(fixtureFile, "utf8"));
}

function readConfig() {
  if (!existsSync(configPath)) return {};
  const raw = readFileSync(configPath, "utf8");
  if (raw.trim() === "") return {};
  return Bun.TOML.parse(raw);
}

function parseKeyPath(keyPath) {
  const tokens = [];
  let index = 0;
  while (index < keyPath.length) {
    if (keyPath[index] === ".") {
      index += 1;
      continue;
    }
    if (keyPath[index] === '"') {
      index += 1;
      let token = "";
      while (index < keyPath.length && keyPath[index] !== '"') {
        if (keyPath[index] === "\\\\" && index + 1 < keyPath.length) {
          index += 1;
          token += keyPath[index];
          index += 1;
        } else {
          token += keyPath[index];
          index += 1;
        }
      }
      index += 1;
      tokens.push(token);
    } else {
      let token = "";
      while (index < keyPath.length && keyPath[index] !== ".") {
        token += keyPath[index];
        index += 1;
      }
      tokens.push(token);
    }
  }
  return tokens;
}

function setKeyPath(root, keyPath, value) {
  const tokens = parseKeyPath(keyPath);
  let current = root;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const seg = tokens[i];
    if (!isPlainObject(current[seg])) {
      if (value === null) return;
      current[seg] = {};
    }
    current = current[seg];
  }
  const leaf = tokens[tokens.length - 1];
  if (leaf !== undefined) {
    if (value === null) {
      delete current[leaf];
    } else {
      current[leaf] = value;
    }
  }
}

function formatTomlKey(segment) {
  if (/^[A-Za-z0-9_-]+$/.test(segment)) return segment;
  const escaped = segment.replaceAll("\\\\", "\\\\\\\\").replaceAll('"', '\\\\"');
  return '"' + escaped + '"';
}

function formatTomlValue(value) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return "[" + value.map(formatTomlValue).join(", ") + "]";
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => formatTomlKey(k) + " = " + formatTomlValue(v));
    return "{ " + entries.join(", ") + " }";
  }
  return '""';
}

function serializeToml(obj, prefix = []) {
  const lines = [];
  const entries = Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const scalars = entries.filter(([, v]) => !isPlainObject(v));
  const tables = entries.filter(([, v]) => isPlainObject(v));
  if (prefix.length > 0 && scalars.length > 0) {
    lines.push("[" + prefix.map(formatTomlKey).join(".") + "]");
  }
  for (const [k, v] of scalars) {
    lines.push(formatTomlKey(k) + " = " + formatTomlValue(v));
  }
  if (scalars.length > 0 && tables.length > 0) {
    lines.push("");
  }
  for (const [k, v] of tables) {
    const sub = serializeToml(v, [...prefix, k]);
    if (sub.length > 0) {
      lines.push(sub);
    }
  }
  return lines.join("\\n");
}

function writeConfig(config) {
  mkdirSync(dirname(configPath), { recursive: true });
  const text = serializeToml(config).trimEnd() + "\\n";
  writeFileSync(configPath, text, "utf8");
}

function appendLog(entry) {
  if (!logFile) return;
  const existing = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  writeFileSync(logFile, existing + JSON.stringify(entry) + "\\n", "utf8");
}

const input = await new Response(Bun.stdin.stream()).text();
const lines = input.split("\\n").map((line) => line.trim()).filter((line) => line.length > 0);
const fixture = readFixture();

for (const line of lines) {
  const req = JSON.parse(line);
  appendLog({ method: req.method, params: req.params ?? null });
  if (fixture.swapLinkOnMethod && req.method === fixture.swapLinkOnMethod.method) {
    rmSync(fixture.swapLinkOnMethod.linkPath, { recursive: true, force: true });
    symlinkSync(fixture.swapLinkOnMethod.targetPath, fixture.swapLinkOnMethod.linkPath);
  }
  if (req.id === undefined) continue;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { userAgent: "codex-stub/0.171.0" } }) + "\\n");
    continue;
  }
  if (req.method === "config/read") {
    if (fixture.configReadError) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: fixture.configReadError } }) + "\\n");
      continue;
    }
    const cfg = readConfig();
    if (isPlainObject(cfg.marketplaces)) {
      for (const [name, entry] of Object.entries(cfg.marketplaces)) {
        if (isPlainObject(entry)) {
          cfg.marketplaces[name] = { ref: null, last_revision: null, ...entry };
        }
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { config: cfg } }) + "\\n");
    continue;
  }
  if (req.method === "hooks/list") {
    if (fixture.hooksListError) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { data: [{ hooks: [], errors: [{ message: fixture.hooksListError }] }] } }) + "\\n");
      continue;
    }
    const config = readConfig();
    const state = isPlainObject(config.hooks) && isPlainObject(config.hooks.state) ? config.hooks.state : {};
    const hooks = fixture.hooks.map((hook) => {
      const record = isPlainObject(state[hook.key]) ? state[hook.key] : null;
      const trustedHash = record && typeof record.trusted_hash === "string" ? record.trusted_hash : null;
      const trustStatus =
        trustedHash === null
          ? "untrusted"
          : trustedHash === hook.currentHash
            ? "trusted"
            : "modified";
      return {
        key: hook.key,
        sourcePath: hook.sourcePath,
        enabled: hook.enabled,
        currentHash: hook.currentHash,
        trustStatus,
      };
    });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { data: [{ hooks, errors: [] }] } }) + "\\n");
    continue;
  }
  if (req.method === "plugin/read") {
    const pluginName = req.params && typeof req.params.pluginName === "string" ? req.params.pluginName : "";
    const entry = fixture.plugins[pluginName];
    if (!entry) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32004, message: "plugin not found: " + pluginName } }) + "\\n");
      continue;
    }
    if (!entry.ok) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: entry.error } }) + "\\n");
      continue;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        version: null,
        localVersion: null,
        installedAt: null,
        ...(typeof entry.installedPath === "string" ? { installedPath: entry.installedPath } : {}),
        source: { type: entry.sourceType, path: entry.sourcePath },
      },
    }) + "\\n");
    continue;
  }
  if (req.method === "config/batchWrite") {
    if (!fixture.dropBatchWrite) {
      const config = readConfig();
      const edits = Array.isArray(req.params?.edits) ? req.params.edits : [];
      for (const edit of edits) {
        setKeyPath(config, edit.keyPath, edit.value);
      }
      writeConfig(config);
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\\n");
    continue;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown method: " + req.method } }) + "\\n");
}
`;

export function installCodexStub(
  root: string,
  binDir: string,
  config: CodexStubConfig,
): {
  readonly codexLogFile: string;
  readonly codexFixtureFile: string;
} {
  const codexLogFile = join(root, "codex-requests.jsonl");
  const codexFixtureFile = join(root, "codex-fixture.json");
  const serverScriptPath = join(root, "codex-stub-server.ts");
  writeFileSync(codexLogFile, "");
  writeFileSync(codexFixtureFile, `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(serverScriptPath, stubServerScript);

  const realRoot = realpathSync.native(root);
  const wrapper = `#!/bin/sh
if [ "$1" = "app-server" ]; then
  CODEX_STUB_ROOT="${realRoot}" CODEX_STUB_LOG="${codexLogFile}" CODEX_STUB_FIXTURE="${codexFixtureFile}" exec "${process.execPath}" run "${serverScriptPath}"
fi
printf 'unexpected codex args: %s\\n' "$*" >&2
exit 2
`;
  const codexBin = join(binDir, "codex");
  writeFileSync(codexBin, wrapper);
  chmodSync(codexBin, 0o755);

  return { codexLogFile, codexFixtureFile };
}

export type RecordedCodexRequest = {
  readonly method: string;
  readonly params: unknown;
};

export function readCodexRequests(
  codexLogFile: string,
): readonly RecordedCodexRequest[] {
  const raw = readFileSync(codexLogFile, "utf8").trim();
  if (raw === "") return [];
  return raw.split("\n").map((line) => {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`Invalid recorded codex request: ${line}`);
    }
    const method: unknown = Reflect.get(parsed, "method");
    const params: unknown = Reflect.get(parsed, "params");
    return {
      method: typeof method === "string" ? method : "",
      params,
    };
  });
}

export function createCodexMarketplaceClone(
  marketplaceDir: string,
  files: Readonly<Record<string, string>> = { "README.md": "# skills\n" },
): {
  readonly commit: string;
} {
  mkdirSync(marketplaceDir, { recursive: true });
  const fileNames = Object.keys(files);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(marketplaceDir, relPath);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, content);
  }
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["add", ...fileNames],
    ["commit", "--quiet", "-m", "initial"],
  ]) {
    const res = Bun.spawnSync(["git", ...args], {
      cwd: marketplaceDir,
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: marketplaceDir,
    env: gitEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (head.exitCode !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${head.stderr.toString()}`);
  }
  return { commit: head.stdout.toString().trim() };
}

export function populateInstalledPluginCopy(
  codexHome: string,
  marketplaceName: string,
  pluginName: string,
  sourceDir: string,
): string {
  const installedDir = join(
    codexHome,
    "plugins",
    "cache",
    marketplaceName,
    pluginName,
    "local",
  );
  mkdirSync(installedDir, { recursive: true });
  for (const entry of readdirSync(sourceDir)) {
    if (entry === ".git") continue;
    cpSync(join(sourceDir, entry), join(installedDir, entry), {
      recursive: true,
    });
  }
  return installedDir;
}

function resolveRealGit(): string {
  const realGit = Bun.which("git");
  if (realGit === null) {
    throw new Error("git is required on PATH for Codex tests.");
  }
  return realGit;
}

export function installPinnedGitShim(
  binDir: string,
  fixtureCommit: string,
  repoPinnedCommit: string,
): void {
  const realGit = resolveRealGit();
  const script = `#!/bin/sh
case "$*" in
  *"rev-parse HEAD"*)
    out=$("${realGit}" "$@")
    status=$?
    if [ "$status" -eq 0 ] && [ "$out" = "${fixtureCommit}" ]; then
      printf '%s\\n' "${repoPinnedCommit}"
      exit 0
    fi
    printf '%s\\n' "$out"
    exit "$status"
    ;;
esac
exec "${realGit}" "$@"
`;
  const gitShim = join(binDir, "git");
  writeFileSync(gitShim, script);
  chmodSync(gitShim, 0o755);
}

export function commitCloneChange(
  marketplaceDir: string,
  relPath: string,
  content: string,
): void {
  writeFileSync(join(marketplaceDir, relPath), content);
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const realGit = resolveRealGit();
  for (const args of [
    ["-C", marketplaceDir, "add", relPath],
    ["-C", marketplaceDir, "commit", "--quiet", "-m", "advance"],
  ]) {
    const res = Bun.spawnSync([realGit, ...args], {
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
}
