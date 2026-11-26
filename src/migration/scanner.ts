import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isMissingError, resolvePathSafely } from "../shared/filesystem.ts";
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
  deepLinkRoots,
  flatTextDirs,
  harnessTextFiles,
  isSecretOrUnresolvedPath,
  lstatOrNull,
  readSecretCheckedFile,
  recursiveTextDirs,
  shellStartupFiles,
  skippedLinkWalkDirs,
  statOrNull,
} from "./scan-files.ts";
import {
  extractShellSourceDirectives,
  resolveShellSourceExpression,
  type ShellSourceDirective,
} from "./shell-source.ts";

type ScanContext = {
  readonly home: string;
  readonly oldRoots: readonly string[];
  readonly needle: RegExp;
  readonly findings: ScanFinding[];
  readonly visitedShellFiles: Set<string>;
};

function recordUnreadable(ctx: ScanContext, pathValue: string): void {
  ctx.findings.push({ kind: "unreadable", path: pathValue, location: null });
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
  } catch (error) {
    if (!isMissingError(error)) recordUnreadable(ctx, pathValue);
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
  } catch (error) {
    if (!isMissingError(error) && !isSecretPath(root)) {
      recordUnreadable(ctx, root);
    }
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

function readSafeRegularFile(ctx: ScanContext, pathValue: string) {
  return readSecretCheckedFile(pathValue, (target) => {
    checkSymlink(ctx, target, "link");
  });
}

function checkTextFile(ctx: ScanContext, pathValue: string): void {
  const loaded = readSafeRegularFile(ctx, pathValue);
  if (loaded.status === "unreadable") {
    recordUnreadable(ctx, pathValue);
    return;
  }
  if (loaded.status === "loaded") {
    scanTextLines(ctx, pathValue, loaded.content);
  }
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

function isDirectiveGuardedForTarget(
  directive: ShellSourceDirective,
  targetPath: string,
  fromFile: string,
  home: string,
): boolean {
  for (const guardedRaw of directive.guardedTargets) {
    if (guardedRaw === directive.rawTarget) return true;
    const expanded = resolveShellSourceExpression(guardedRaw, home);
    if (expanded.unresolved) continue;
    if (resolveRelativeSourcePath(expanded.resolved, fromFile) === targetPath) {
      return true;
    }
  }
  return false;
}

function followSingleShellDirective(
  ctx: ScanContext,
  filePath: string,
  directive: ShellSourceDirective,
): void {
  const expanded = resolveShellSourceExpression(directive.rawTarget, ctx.home);
  if (expanded.unresolved) {
    recordLineFinding(ctx, "unresolved-source", filePath, directive.lineNumber);
    return;
  }
  const targetPath = resolveRelativeSourcePath(expanded.resolved, filePath);
  const guarded = isDirectiveGuardedForTarget(
    directive,
    targetPath,
    filePath,
    ctx.home,
  );
  if (isSecretPath(targetPath)) return;
  const resolvedTarget = resolvePathSafely(targetPath);
  if (resolvedTarget === null) {
    if (!guarded) {
      recordLineFinding(
        ctx,
        "unresolved-source",
        filePath,
        directive.lineNumber,
      );
    }
    return;
  }
  if (isSecretPath(resolvedTarget)) return;
  if (
    ctx.needle.test(directive.rawTarget) ||
    isPathInsideRoots(targetPath, ctx.oldRoots) ||
    isPathInsideRoots(resolvedTarget, ctx.oldRoots)
  ) {
    recordLineFinding(ctx, "mentions", filePath, directive.lineNumber);
    return;
  }
  const loaded = readSafeRegularFile(ctx, targetPath);
  if (loaded.status === "unreadable") {
    recordUnreadable(ctx, targetPath);
    return;
  }
  if (loaded.status !== "loaded") {
    if (!guarded && loaded.status === "absent") {
      recordLineFinding(
        ctx,
        "unresolved-source",
        filePath,
        directive.lineNumber,
      );
    }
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
  for (const directive of extractShellSourceDirectives(loaded.content)) {
    followSingleShellDirective(ctx, filePath, directive);
  }
}

function scanShellFileRecursive(ctx: ScanContext, filePath: string): void {
  const loaded = readSafeRegularFile(ctx, filePath);
  if (loaded.status === "unreadable") {
    recordUnreadable(ctx, filePath);
    return;
  }
  if (loaded.status === "loaded") {
    scanLoadedShellFile(ctx, filePath, loaded);
  }
}

function collectFilesInDirectory(
  ctx: ScanContext,
  dirPath: string,
  recursive: boolean,
  suffixFilter: string | null,
  out: string[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch (error) {
    if (!isMissingError(error) && !isSecretPath(dirPath)) {
      recordUnreadable(ctx, dirPath);
    }
    return;
  }
  for (const name of entries) {
    const full = join(dirPath, name);
    const stat = lstatOrNull(full);
    if (stat === null) continue;
    if (stat.isDirectory()) {
      if (recursive) {
        collectFilesInDirectory(ctx, full, true, suffixFilter, out);
      }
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
  const loaded = readSecretCheckedFile(ledgerPath);
  if (loaded.status === "unreadable") {
    recordUnreadable(ctx, ledgerPath);
    return;
  }
  if (loaded.status !== "loaded") return;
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
  } catch (error) {
    if (!isMissingError(error)) recordUnreadable(ctx, migrationDir);
    return;
  }
  for (const name of entries) {
    scanSingleLedgerEntry(ctx, join(migrationDir, name));
  }
}

function scanClaudeJson(ctx: ScanContext): void {
  const claudeJsonPath = join(ctx.home, ".claude.json");
  const loaded = readSafeRegularFile(ctx, claudeJsonPath);
  if (loaded.status === "unreadable") {
    recordUnreadable(ctx, claudeJsonPath);
    return;
  }
  if (loaded.status !== "loaded") return;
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

function scanCrontab(ctx: ScanContext, crontab: CrontabInspection): void {
  if (!crontab.readable) {
    recordUnreadable(ctx, "user crontab");
    return;
  }
  if (crontab.stdout.length === 0) return;
  const lines = crontab.stdout.split("\n");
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

export type CrontabInspection =
  | { readonly readable: true; readonly stdout: string }
  | { readonly readable: false };

export type ScanHomeOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
  readonly pathEnv: string;
  readonly crontab: CrontabInspection;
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
    collectFilesInDirectory(
      ctx,
      join(options.home, rel),
      false,
      null,
      globbedFiles,
    );
  }
  for (const rel of recursiveTextDirs) {
    collectFilesInDirectory(
      ctx,
      join(options.home, rel),
      true,
      null,
      globbedFiles,
    );
  }
  collectFilesInDirectory(
    ctx,
    join(options.home, "Library/LaunchAgents"),
    false,
    ".plist",
    globbedFiles,
  );
  for (const filePath of globbedFiles) checkTextFile(ctx, filePath);

  scanClaudeJson(ctx);
  scanPathEntries(ctx, options.pathEnv);
  scanCrontab(ctx, options.crontab);

  for (const issue of checkRouteFiles(
    loadRouteFileTemplates(options.repoRoot),
    options.home,
    { requireExisting: false },
  )) {
    ctx.findings.push({
      kind: issue.kind,
      path: issue.file,
      location:
        issue.kind === "unreadable" ? null : `line ${String(issue.line)}`,
    });
  }

  return deduplicateFindings(ctx.findings);
}
