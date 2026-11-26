import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { resolvePathSafely } from "../shared/filesystem.ts";
import { checkRouteFiles, computeOldCheckoutRoots } from "./route-check.ts";
import {
  buildOldCheckoutNeedle,
  deduplicateFindings,
  extractLedgerDestination,
  findClaudeJsonMentions,
  isPathInsideRoots,
  isSecretPath,
  parseMigrationConfig,
  type ScanFinding,
} from "./rules.ts";
import {
  extractShellSourceTargets,
  joinLogicalShellLines,
  resolveShellSourceExpression,
  type ShellSourceDirective,
} from "./shell-source.ts";

const skippedLinkWalkDirs = new Set([
  "projects",
  "cache",
  "node_modules",
  "brain",
  "conversations",
  "sessions",
  "file-history",
  "shell-snapshots",
  "todos",
]);

const deepLinkRoots = [
  ".config",
  ".claude",
  ".codex",
  ".gemini",
  ".pi",
  ".agents",
  ".local/bin",
  "Library/LaunchAgents",
  "Library/Application Support/Code/User",
  "plugins",
] as const;

const shellStartupFiles = [
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".config/zsh/server.zsh",
] as const;

const harnessTextFiles = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/hooks.json",
  ".claude/CLAUDE.md",
  ".claude/plugins/known_marketplaces.json",
  ".claude/plugins/installed_plugins.json",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".codex/AGENTS.md",
  ".gemini/settings.json",
  ".gemini/AGENTS.md",
  ".gemini/config/hooks.json",
  ".gemini/config/config.json",
  ".gemini/config/mcp_config.json",
  ".pi/agent/AGENTS.md",
  ".pi/agent/settings.json",
  ".agents/.skill-lock.json",
  "Library/Application Support/Code/User/settings.json",
  "Library/Application Support/Code/User/mcp.json",
  "Library/Application Support/Code/User/tasks.json",
  "Library/Application Support/Code/User/keybindings.json",
] as const;

const recursiveTextDirs = [
  ".claude/hooks",
  ".codex/hooks",
  ".gemini/config/hooks",
] as const;

const flatTextDirs = [".claude/rules", ".claude/agents"] as const;

type ScanContext = {
  readonly home: string;
  readonly oldRoots: readonly string[];
  readonly needle: RegExp;
  readonly findings: ScanFinding[];
  readonly visitedShellFiles: Set<string>;
};

function lstatOrNull(pathValue: string) {
  try {
    return lstatSync(pathValue);
  } catch {
    return null;
  }
}

function statOrNull(pathValue: string) {
  try {
    return statSync(pathValue);
  } catch {
    return null;
  }
}

function isSecretOrUnresolvedPath(pathValue: string): boolean {
  if (isSecretPath(pathValue)) return true;
  const resolved = resolvePathSafely(pathValue);
  return resolved === null || isSecretPath(resolved);
}

function checkSymlink(
  ctx: ScanContext,
  pathValue: string,
  kind: "link" | "inventory-link",
): void {
  const stat = lstatOrNull(pathValue);
  if (stat === null || !stat.isSymbolicLink()) return;
  let raw: string;
  try {
    raw = readlinkSync(pathValue);
  } catch {
    return;
  }
  const absRaw = isAbsolute(raw)
    ? resolve(raw)
    : resolve(dirname(pathValue), raw);
  const resolved = resolvePathSafely(pathValue);
  if (
    (resolved !== null && isPathInsideRoots(resolved, ctx.oldRoots)) ||
    ctx.needle.test(raw) ||
    isPathInsideRoots(absRaw, ctx.oldRoots)
  ) {
    ctx.findings.push({ kind, path: pathValue, location: null });
  }
}

function walkLinks(
  ctx: ScanContext,
  root: string,
  maxDepth: number | null,
  currentDepth = 0,
): void {
  const rootStat = lstatOrNull(root);
  if (rootStat === null) return;
  checkSymlink(ctx, root, "link");
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  if (maxDepth !== null && currentDepth >= maxDepth) return;

  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    const child = join(root, name);
    checkSymlink(ctx, child, "link");
    if (skippedLinkWalkDirs.has(name)) continue;
    const childStat = lstatOrNull(child);
    if (
      childStat !== null &&
      !childStat.isSymbolicLink() &&
      childStat.isDirectory()
    ) {
      walkLinks(ctx, child, maxDepth, currentDepth + 1);
    }
  }
}

function scanTextLines(
  ctx: ScanContext,
  filePath: string,
  content: string,
): void {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (ctx.needle.test(lines[index] ?? "")) {
      recordLineFinding(ctx, "mentions", filePath, index + 1);
    }
  }
}

function readResolvedRegularFile(
  realPath: string,
): { readonly realPath: string; readonly content: string } | null {
  const realStat = lstatOrNull(realPath);
  if (realStat === null || !realStat.isFile()) return null;
  try {
    return { realPath, content: readFileSync(realPath, "utf8") };
  } catch {
    return null;
  }
}

function readUnlinkedSecretCheckedFile(
  pathValue: string,
): { readonly realPath: string; readonly content: string } | null {
  if (lstatOrNull(pathValue) === null || isSecretPath(pathValue)) return null;
  const realPath = resolvePathSafely(pathValue);
  if (realPath === null || isSecretPath(realPath)) return null;
  return readResolvedRegularFile(realPath);
}

function readSafeRegularFile(
  ctx: ScanContext,
  pathValue: string,
): { readonly realPath: string; readonly content: string } | null {
  if (lstatOrNull(pathValue) === null || isSecretPath(pathValue)) return null;
  const realPath = resolvePathSafely(pathValue);
  if (realPath !== null && isSecretPath(realPath)) return null;
  checkSymlink(ctx, pathValue, "link");
  if (realPath === null) return null;
  return readResolvedRegularFile(realPath);
}

function checkTextFile(ctx: ScanContext, pathValue: string): void {
  const loaded = readSafeRegularFile(ctx, pathValue);
  if (loaded !== null) scanTextLines(ctx, pathValue, loaded.content);
}

function resolveRelativeSourcePath(
  candidate: string,
  fromFile: string,
): string {
  return isAbsolute(candidate)
    ? resolve(candidate)
    : resolve(dirname(fromFile), candidate);
}

function recordLineFinding(
  ctx: ScanContext,
  kind: "mentions" | "unresolved-source" | "crontab",
  filePath: string,
  lineNumber: number,
): void {
  ctx.findings.push({
    kind,
    path: filePath,
    location: `line ${String(lineNumber)}`,
  });
}

function followSingleShellDirective(
  ctx: ScanContext,
  filePath: string,
  directive: ShellSourceDirective,
  lineNumber: number,
): void {
  const expanded = resolveShellSourceExpression(directive.rawTarget, ctx.home);
  if (expanded.unresolved) {
    recordLineFinding(ctx, "unresolved-source", filePath, lineNumber);
    return;
  }
  const targetPath = resolveRelativeSourcePath(expanded.resolved, filePath);
  if (isSecretPath(targetPath)) return;
  const resolvedTarget = resolvePathSafely(targetPath);
  if (resolvedTarget === null) {
    if (!directive.guarded)
      recordLineFinding(ctx, "unresolved-source", filePath, lineNumber);
    return;
  }
  if (isSecretPath(resolvedTarget)) return;
  if (
    ctx.needle.test(directive.rawTarget) ||
    isPathInsideRoots(targetPath, ctx.oldRoots) ||
    isPathInsideRoots(resolvedTarget, ctx.oldRoots)
  ) {
    recordLineFinding(ctx, "mentions", filePath, lineNumber);
    return;
  }
  const loaded = readSafeRegularFile(ctx, targetPath);
  if (loaded === null) {
    if (!directive.guarded)
      recordLineFinding(ctx, "unresolved-source", filePath, lineNumber);
    return;
  }
  scanLoadedShellFile(ctx, targetPath, loaded);
}

function scanLoadedShellFile(
  ctx: ScanContext,
  filePath: string,
  loaded: { readonly realPath: string; readonly content: string },
): void {
  if (ctx.visitedShellFiles.has(loaded.realPath)) return;
  ctx.visitedShellFiles.add(loaded.realPath);
  scanTextLines(ctx, filePath, loaded.content);
  for (const logicalLine of joinLogicalShellLines(loaded.content)) {
    for (const directive of extractShellSourceTargets(logicalLine.text)) {
      followSingleShellDirective(
        ctx,
        filePath,
        directive,
        logicalLine.lineNumber,
      );
    }
  }
}

function scanShellFileRecursive(ctx: ScanContext, filePath: string): void {
  const loaded = readSafeRegularFile(ctx, filePath);
  if (loaded === null) return;
  scanLoadedShellFile(ctx, filePath, loaded);
}

function collectFilesInDirectory(
  dirPath: string,
  recursive: boolean,
  suffixFilter: string | null,
  out: string[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dirPath, name);
    const stat = lstatOrNull(full);
    if (stat === null) continue;
    if (stat.isDirectory()) {
      if (recursive) collectFilesInDirectory(full, true, suffixFilter, out);
      continue;
    }
    if (suffixFilter === null || name.endsWith(suffixFilter)) out.push(full);
  }
}

function scanSingleLedgerEntry(ctx: ScanContext, entryPath: string): void {
  if (isSecretOrUnresolvedPath(entryPath)) return;
  const stat = lstatOrNull(entryPath);
  if (stat === null) return;
  const ledgerPath = stat.isDirectory()
    ? join(entryPath, "ledger.jsonl")
    : entryPath;
  const loaded = readUnlinkedSecretCheckedFile(ledgerPath);
  if (loaded === null) return;
  for (const line of loaded.content.split("\n")) {
    const dest = extractLedgerDestination(line);
    if (dest !== null) checkSymlink(ctx, dest, "inventory-link");
  }
}

function scanMigrationLedgers(ctx: ScanContext, stateRoot: string): void {
  const migrationDir = join(stateRoot, "migration");
  if (isSecretOrUnresolvedPath(migrationDir)) return;
  let entries: string[];
  try {
    entries = readdirSync(migrationDir);
  } catch {
    return;
  }
  for (const name of entries) {
    scanSingleLedgerEntry(ctx, join(migrationDir, name));
  }
}

function scanClaudeJson(ctx: ScanContext): void {
  const claudeJsonPath = join(ctx.home, ".claude.json");
  const loaded = readSafeRegularFile(ctx, claudeJsonPath);
  if (loaded === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(loaded.content);
  } catch {
    scanTextLines(ctx, claudeJsonPath, loaded.content);
    return;
  }
  for (const keyPath of findClaudeJsonMentions(
    parsed,
    ctx.oldRoots,
    ctx.needle,
  )) {
    ctx.findings.push({
      kind: "mentions",
      path: claudeJsonPath,
      location: keyPath,
    });
  }
}

function scanPathEntries(ctx: ScanContext, pathEnv: string): void {
  for (const entry of pathEnv.split(delimiter)) {
    if (entry.length === 0) continue;
    const stat = statOrNull(entry);
    if (stat === null || !stat.isDirectory()) continue;
    const resolved = resolvePathSafely(entry);
    if (resolved !== null && isPathInsideRoots(resolved, ctx.oldRoots)) {
      ctx.findings.push({ kind: "path-entry", path: entry, location: "PATH" });
    }
  }
}

function scanCrontab(ctx: ScanContext, crontabStdout: string): void {
  if (crontabStdout.length === 0) return;
  const lines = crontabStdout.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (ctx.needle.test(lines[index] ?? "")) {
      recordLineFinding(ctx, "crontab", "user crontab", index + 1);
    }
  }
}

function loadRouteFileTemplates(repoRoot: string): readonly string[] {
  const configPath = join(repoRoot, "migration.json");
  if (!existsSync(configPath)) return [];
  return parseMigrationConfig(JSON.parse(readFileSync(configPath, "utf8")))
    .routeFiles;
}

export type ScanHomeOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
  readonly pathEnv: string;
  readonly crontabStdout: string;
};

export function scanHomeForOldCheckout(
  options: ScanHomeOptions,
): readonly ScanFinding[] {
  const oldRoots = computeOldCheckoutRoots(options.home);
  const needle = buildOldCheckoutNeedle(options.home, oldRoots);
  const ctx: ScanContext = {
    home: options.home,
    oldRoots,
    needle,
    findings: [],
    visitedShellFiles: new Set<string>(),
  };

  walkLinks(ctx, options.home, 2);
  for (const rel of deepLinkRoots) {
    walkLinks(ctx, join(options.home, rel), null);
  }
  scanMigrationLedgers(ctx, options.stateRoot);

  for (const rel of shellStartupFiles) {
    scanShellFileRecursive(ctx, join(options.home, rel));
  }
  for (const rel of harnessTextFiles) {
    checkTextFile(ctx, join(options.home, rel));
  }

  const globbedFiles: string[] = [];
  for (const rel of flatTextDirs) {
    collectFilesInDirectory(join(options.home, rel), false, null, globbedFiles);
  }
  for (const rel of recursiveTextDirs) {
    collectFilesInDirectory(join(options.home, rel), true, null, globbedFiles);
  }
  collectFilesInDirectory(
    join(options.home, "Library/LaunchAgents"),
    false,
    ".plist",
    globbedFiles,
  );
  for (const filePath of globbedFiles) checkTextFile(ctx, filePath);

  scanClaudeJson(ctx);
  scanPathEntries(ctx, options.pathEnv);
  scanCrontab(ctx, options.crontabStdout);

  for (const issue of checkRouteFiles(
    loadRouteFileTemplates(options.repoRoot),
    options.home,
    { requireExisting: false },
  )) {
    ctx.findings.push({
      kind: issue.kind,
      path: issue.file,
      location: `line ${String(issue.line)}`,
    });
  }

  return deduplicateFindings(ctx.findings);
}
