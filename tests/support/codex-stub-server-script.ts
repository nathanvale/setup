export const stubServerScript = `import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

function remapFixturePath(targetPath) {
  const fromRoot = fixture.rewritePathsFromCodexHome;
  if (typeof fromRoot !== "string" || fromRoot.length === 0 || typeof targetPath !== "string") {
    return targetPath;
  }
  const rel = relative(fromRoot, targetPath);
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
    return join(codexHome, rel);
  }
  return targetPath;
}

function listedMarketplaces(fixture) {
  if (Array.isArray(fixture.marketplaces)) {
    return fixture.marketplaces.map((market) => ({
      name: market.name,
      path: remapFixturePath(market.path),
    }));
  }
  const byName = new Map();
  for (const entry of Object.values(fixture.plugins || {})) {
    if (
      entry &&
      typeof entry.marketplaceName === "string" &&
      typeof entry.marketplacePath === "string" &&
      !byName.has(entry.marketplaceName)
    ) {
      byName.set(entry.marketplaceName, {
        name: entry.marketplaceName,
        path: remapFixturePath(entry.marketplacePath),
      });
    }
  }
  return [...byName.values()];
}

const fixture = readFixture();

function handleLine(line) {
  const req = JSON.parse(line);
  appendLog({ method: req.method, params: req.params ?? null });
  if (fixture.swapLinkOnMethod && req.method === fixture.swapLinkOnMethod.method) {
    rmSync(fixture.swapLinkOnMethod.linkPath, { recursive: true, force: true });
    symlinkSync(fixture.swapLinkOnMethod.targetPath, fixture.swapLinkOnMethod.linkPath);
  }
  if (fixture.exitEarlyOnMethod && req.method === fixture.exitEarlyOnMethod) {
    process.stderr.write("stub exiting early on " + req.method + "\\n");
    process.exit(1);
  }
  if (req.id === undefined) return;
  if (fixture.hangOnMethod && req.method === fixture.hangOnMethod) {
    return;
  }
  if (req.method === "initialize") {
    if (fixture.simulateCodexHomeWrites) {
      const stagingDir = join(codexHome, ".tmp", ".staging");
      mkdirSync(stagingDir, { recursive: true });
      writeFileSync(join(stagingDir, "state_5.sqlite"), "stub-sqlite");
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { userAgent: "codex-stub/0.171.0" } }) + "\\n");
    return;
  }
  if (req.method === "config/read") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/codex/status", params: { ready: true } }) + "\\n");
    if (fixture.configReadError) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: fixture.configReadError } }) + "\\n");
      return;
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
    return;
  }
  if (req.method === "hooks/list") {
    if (fixture.simulateCodexHomeWrites) {
      const hookTrustDir = join(codexHome, ".hook-trust");
      mkdirSync(hookTrustDir, { recursive: true });
      writeFileSync(join(hookTrustDir, "probe-sha256"), "stub-trust");
    }
    if (fixture.hooksListError) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { data: [{ hooks: [], errors: [{ message: fixture.hooksListError }] }] } }) + "\\n");
      return;
    }
    const config = readConfig();
    const state = isPlainObject(config.hooks) && isPlainObject(config.hooks.state) ? config.hooks.state : {};
    const pluginsConfig = isPlainObject(config.plugins) ? config.plugins : {};
    const hooks = fixture.hooks
      .filter((hook) => {
        const colonIndex = hook.key.indexOf(":");
        const prefix = colonIndex > 0 ? hook.key.slice(0, colonIndex) : "";
        if (prefix.includes("@")) {
          const pluginEntry = pluginsConfig[prefix];
          return isPlainObject(pluginEntry) && pluginEntry.enabled === true;
        }
        return true;
      })
      .map((hook) => {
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
          sourcePath: remapFixturePath(hook.sourcePath),
          enabled: hook.enabled,
          currentHash: hook.currentHash,
          trustStatus,
        };
      });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { data: [{ hooks, errors: [] }] } }) + "\\n");
    return;
  }
  if (req.method === "plugin/list") {
    if (fixture.pluginListError) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: fixture.pluginListError } }) + "\\n");
      return;
    }
    const marketplaces = listedMarketplaces(fixture).map((market) => {
      const plugins = Object.entries(fixture.plugins || {})
        .filter(([, entry]) => entry && entry.ok && entry.marketplaceName === market.name)
        .map(([pluginName, entry]) => ({
          id: pluginName + "@" + market.name,
          name: pluginName,
          source: { type: entry.sourceType, path: entry.sourcePath },
          installed: true,
          enabled: true,
        }));
      return {
        name: market.name,
        path: market.path,
        plugins,
      };
    });
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        marketplaces,
        marketplaceLoadErrors: [],
        featuredPluginIds: [],
      },
    }) + "\\n");
    return;
  }
  if (req.method === "plugin/read") {
    const pluginName = req.params && typeof req.params.pluginName === "string" ? req.params.pluginName : "";
    const marketplacePath = req.params && typeof req.params.marketplacePath === "string" ? req.params.marketplacePath : "";
    const remoteMarketplaceName = req.params && typeof req.params.remoteMarketplaceName === "string" ? req.params.remoteMarketplaceName : "";
    if ((marketplacePath.length === 0) === (remoteMarketplaceName.length === 0)) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32600, message: "plugin/read requires exactly one of marketplacePath or remoteMarketplaceName" } }) + "\\n");
      return;
    }
    const entry = fixture.plugins[pluginName];
    if (!entry) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32004, message: "plugin not found: " + pluginName } }) + "\\n");
      return;
    }
    const listed = listedMarketplaces(fixture).find((market) => market.name === entry.marketplaceName);
    if (!listed || marketplacePath !== listed.path) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32600, message: "plugin/read marketplacePath must match the listed manifest file: " + marketplacePath } }) + "\\n");
      return;
    }
    if (!entry.ok) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: entry.error } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        plugin: {
          marketplaceName: entry.marketplaceName,
          marketplacePath: listed.path,
          summary: {
            id: pluginName + "@" + entry.marketplaceName,
            version: null,
            localVersion: null,
            name: pluginName,
            source: { type: entry.sourceType, path: remapFixturePath(entry.sourcePath) },
            installed: true,
            installedAt: null,
            enabled: true,
          },
          description: "",
          skills: [],
        },
      },
    }) + "\\n");
    return;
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
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown method: " + req.method } }) + "\\n");
}

let buffer = "";
let closed = false;
const pendingLines = [];
let scheduled = null;

function flushNext() {
  scheduled = null;
  if (closed) return;
  const line = pendingLines.shift();
  if (line === undefined) return;
  handleLine(line);
  if (!closed && pendingLines.length > 0) {
    scheduled = setTimeout(flushNext, 10);
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (closed) return;
  buffer += chunk;
  let newlineIndex;
  while ((newlineIndex = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (line.length > 0) {
      pendingLines.push(line);
    }
  }
  if (scheduled === null && pendingLines.length > 0) {
    scheduled = setTimeout(flushNext, 10);
  }
});
process.stdin.on("end", () => {
  closed = true;
  if (scheduled !== null) {
    clearTimeout(scheduled);
    scheduled = null;
  }
  pendingLines.length = 0;
  process.exit(0);
});
process.stdin.resume();
`;
