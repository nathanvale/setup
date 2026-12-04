import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { LinkEntry } from "../../src/install/rules.ts";
import {
  extractInlineShellScripts,
  extractLeadingTokens,
  splitShellCommands,
  stripOuterQuotes,
} from "./shell-command-parser.ts";

export type CommandGuardContext = {
  readonly repoRoot: string;
  readonly linkEntries: readonly LinkEntry[];
  readonly namedSystemTools: ReadonlySet<string>;
  readonly namedHomebrewToolExceptions: Readonly<Record<string, string>>;
  readonly namedShellHomePathExceptions: Readonly<Record<string, string>>;
};

const shellBuiltins = new Set([
  ".",
  ":",
  "[",
  "[[",
  "cd",
  "exit",
  "export",
  "false",
  "return",
  "set",
  "shift",
  "source",
  "test",
  "true",
  "unset",
]);

const shellInterpreters = new Set(["bash", "sh", "zsh"]);

const homePrefixSource =
  "(?:\\$HOME|~|/Users/nathanvale|\\$\\{userHome\\}|\\$\\{HOME\\}|\\$\\{env:HOME\\})";
const homePrefixPattern = new RegExp(homePrefixSource);
const repoPathPattern = new RegExp(
  `${homePrefixSource}/((?:code/setup|\\.config)/[A-Za-z0-9_./-]+)`,
  "g",
);
const homePathPattern = new RegExp(
  `${homePrefixSource}/([A-Za-z0-9_./-]+)`,
  "g",
);
const harnessPathPattern = new RegExp(
  `${homePrefixSource}/\\.(?:claude|codex)/([A-Za-z0-9_./-]+)`,
  "g",
);
const shellHomePathPattern =
  /(?:~|\$HOME|\$\{HOME\})\/((?:[A-Za-z0-9_./-]|\\ )+)/g;
const shellFlagCPattern = /^-[a-zA-Z]*c[a-zA-Z]*$/;

function resolveRepoTargetFromLinkMap(
  ctx: CommandGuardContext,
  subPath: string,
): string | null {
  const normalized = subPath.replace(/\/+$/, "");
  for (const entry of ctx.linkEntries) {
    if (!entry.destination.startsWith("~/")) continue;
    const destRel = entry.destination.slice(2);
    if (normalized === destRel) return join(ctx.repoRoot, entry.source);
    if (normalized.startsWith(`${destRel}/`)) {
      return join(
        ctx.repoRoot,
        entry.source,
        normalized.slice(destRel.length + 1),
      );
    }
  }
  return null;
}

function resolveRepoTargetFromHomeSubPath(
  ctx: CommandGuardContext,
  subPath: string,
): string | null {
  if (subPath === "code/setup" || subPath === "code/setup/") {
    return ctx.repoRoot;
  }
  if (subPath.startsWith("code/setup/")) {
    return join(ctx.repoRoot, subPath.slice("code/setup/".length));
  }
  if (subPath.startsWith(".config/")) {
    return join(ctx.repoRoot, "config", subPath.slice(".config/".length));
  }
  if (subPath.startsWith("bin/")) {
    return join(ctx.repoRoot, subPath);
  }
  return resolveRepoTargetFromLinkMap(ctx, subPath);
}

function isKnownBareCommand(
  ctx: CommandGuardContext,
  command: string,
): boolean {
  return (
    ctx.namedSystemTools.has(command) ||
    Object.hasOwn(ctx.namedHomebrewToolExceptions, command) ||
    existsSync(join(ctx.repoRoot, "bin", command))
  );
}

function findMissingPatternPaths(
  ctx: CommandGuardContext,
  text: string,
  pattern: RegExp,
  label: string,
  exceptions?: Readonly<Record<string, string>>,
): string[] {
  const missing: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const subPath = match[1];
    if (subPath === undefined) continue;
    if (exceptions !== undefined && Object.hasOwn(exceptions, subPath)) {
      continue;
    }
    const target = resolveRepoTargetFromHomeSubPath(ctx, subPath);
    if (target === null || !existsSync(target)) {
      missing.push(`${label} -> ${match[0]}`);
    }
  }
  return missing;
}

function isSkippedShellCommand(command: string): boolean {
  return (
    command.length === 0 ||
    shellBuiltins.has(command) ||
    command.startsWith("$") ||
    command.startsWith("/") ||
    homePrefixPattern.test(command)
  );
}

function checkShellScriptCommands(
  ctx: CommandGuardContext,
  script: string,
  sourceLabel: string,
): string[] {
  const missing: string[] = [];
  for (const segment of splitShellCommands(script)) {
    for (const nested of extractInlineShellScripts(segment)) {
      if (nested.length < script.length) {
        missing.push(...checkShellScriptCommands(ctx, nested, sourceLabel));
      }
    }
    const rawCommand = extractLeadingTokens(segment)[0];
    if (rawCommand === undefined) continue;
    const command = stripOuterQuotes(rawCommand);
    if (homePrefixPattern.test(command)) {
      missing.push(
        ...findMissingPatternPaths(ctx, command, homePathPattern, sourceLabel),
      );
      continue;
    }
    if (!isSkippedShellCommand(command) && !isKnownBareCommand(ctx, command)) {
      missing.push(`${sourceLabel} -> ${command}`);
    }
  }
  return missing;
}

function checkRepoPathsInLine(
  ctx: CommandGuardContext,
  filePath: string,
  lineNumber: number,
  line: string,
): string[] {
  if (line.trim().startsWith("#")) return [];
  const label = `${filePath}:${String(lineNumber)}`;
  const missing = findMissingPatternPaths(ctx, line, repoPathPattern, label);
  for (const match of line.matchAll(harnessPathPattern)) {
    missing.push(`${label} -> ${match[0]}`);
  }
  for (const script of extractInlineShellScripts(line)) {
    missing.push(...checkShellScriptCommands(ctx, script, label));
  }
  return missing;
}

function checkLinesInText(
  ctx: CommandGuardContext,
  filePath: string,
  text: string,
  checkLine: (
    ctx: CommandGuardContext,
    filePath: string,
    lineNumber: number,
    line: string,
  ) => string[],
): string[] {
  const missing: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    missing.push(...checkLine(ctx, filePath, index + 1, lines[index] ?? ""));
  }
  return missing;
}

export function checkRepoPathsInText(
  ctx: CommandGuardContext,
  filePath: string,
  text: string,
): string[] {
  return checkLinesInText(ctx, filePath, text, checkRepoPathsInLine);
}

function checkVscodeTaskArgs(
  ctx: CommandGuardContext,
  label: string,
  rawCommand: unknown,
  rawArgs: unknown,
): string[] {
  if (!Array.isArray(rawArgs)) return [];
  const missing: string[] = [];
  const isShellCommand =
    typeof rawCommand === "string" &&
    shellInterpreters.has(basename(rawCommand));
  const sourceLabel = `config/vscode/tasks.json (${label})`;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg: unknown = rawArgs[index];
    if (typeof arg !== "string") continue;
    missing.push(
      ...findMissingPatternPaths(ctx, arg, homePathPattern, sourceLabel),
    );
    const nextArg: unknown = rawArgs[index + 1];
    if (
      isShellCommand &&
      shellFlagCPattern.test(arg) &&
      typeof nextArg === "string"
    ) {
      missing.push(...checkShellScriptCommands(ctx, nextArg, sourceLabel));
    }
  }
  return missing;
}

function checkVscodeTaskCommand(
  ctx: CommandGuardContext,
  label: string,
  rawCommand: unknown,
): string[] {
  if (typeof rawCommand !== "string") return [];
  const sourceLabel = `config/vscode/tasks.json (${label})`;
  const inlineScripts = extractInlineShellScripts(rawCommand);
  if (inlineScripts.length > 0) {
    const missing = findMissingPatternPaths(
      ctx,
      rawCommand,
      homePathPattern,
      sourceLabel,
    );
    for (const script of inlineScripts) {
      missing.push(...checkShellScriptCommands(ctx, script, sourceLabel));
    }
    return missing;
  }
  if (homePrefixPattern.test(rawCommand)) {
    return findMissingPatternPaths(
      ctx,
      rawCommand,
      homePathPattern,
      sourceLabel,
    );
  }
  return isKnownBareCommand(ctx, rawCommand)
    ? []
    : [`${sourceLabel} -> ${rawCommand}`];
}

export function checkVscodeTasks(
  ctx: CommandGuardContext,
  text: string,
): string[] {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) return [];
  const rawTasks: unknown = Reflect.get(parsed, "tasks");
  if (!Array.isArray(rawTasks)) return [];
  const missing: string[] = [];
  for (const item of rawTasks) {
    if (typeof item !== "object" || item === null) continue;
    const rawLabel: unknown = Reflect.get(item, "label");
    const label = typeof rawLabel === "string" ? rawLabel : "unnamed";
    const rawCommand: unknown = Reflect.get(item, "command");
    missing.push(...checkVscodeTaskCommand(ctx, label, rawCommand));
    missing.push(
      ...checkVscodeTaskArgs(ctx, label, rawCommand, Reflect.get(item, "args")),
    );
  }
  return [...new Set(missing)];
}

function isMissingAerospaceCommand(
  ctx: CommandGuardContext,
  command: string,
): boolean {
  if (isKnownBareCommand(ctx, command)) return false;
  if (
    command.startsWith("~/code/setup/") ||
    command.startsWith("$HOME/code/setup/")
  ) {
    const rel = command.replace(/^(?:~|\$HOME)\/code\/setup\//, "");
    return !existsSync(join(ctx.repoRoot, rel));
  }
  return true;
}

export function checkAerospaceCommands(
  ctx: CommandGuardContext,
  text: string,
): string[] {
  const missing: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line.startsWith("#")) continue;
    const command = /exec-and-forget\s+([^\s'"]+)/.exec(line)?.[1];
    if (command !== undefined && isMissingAerospaceCommand(ctx, command)) {
      missing.push(
        `config/aerospace/aerospace.toml:${String(index + 1)} -> ${command}`,
      );
    }
  }
  return missing;
}

function isHomePathInvocation(command: string): boolean {
  return (
    command.startsWith("~/") ||
    command.startsWith("$HOME/") ||
    command.startsWith("${HOME}/")
  );
}

function checkShellLine(
  ctx: CommandGuardContext,
  filePath: string,
  lineNumber: number,
  line: string,
): string[] {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return [];
  const label = `${filePath}:${String(lineNumber)}`;
  const aliasMatch = /^alias\s+[^\s=]+=(.+)$/.exec(trimmed);
  if (aliasMatch?.[1] !== undefined) {
    return findMissingPatternPaths(
      ctx,
      aliasMatch[1],
      shellHomePathPattern,
      label,
      ctx.namedShellHomePathExceptions,
    );
  }
  const missing: string[] = [];
  for (const segment of splitShellCommands(trimmed)) {
    const tokens = extractLeadingTokens(segment);
    const first = tokens[0];
    if (first === undefined) continue;
    const command = stripOuterQuotes(first);
    const targetText =
      command === "source" || command === "."
        ? tokens[1]
        : isHomePathInvocation(command)
          ? command
          : undefined;
    if (targetText !== undefined) {
      missing.push(
        ...findMissingPatternPaths(
          ctx,
          targetText,
          shellHomePathPattern,
          label,
          ctx.namedShellHomePathExceptions,
        ),
      );
    }
  }
  for (const script of extractInlineShellScripts(trimmed)) {
    missing.push(...checkShellScriptCommands(ctx, script, label));
  }
  return missing;
}

export function checkShellFileText(
  ctx: CommandGuardContext,
  filePath: string,
  text: string,
): string[] {
  return checkLinesInText(ctx, filePath, text, checkShellLine);
}

function isNamedShellFile(relPath: string): boolean {
  const name = basename(relPath);
  return (
    name === ".zshrc" ||
    name === ".zshenv" ||
    name === ".zprofile" ||
    name === "alias" ||
    name.endsWith(".zsh") ||
    name.endsWith(".sh")
  );
}

function collectShellFilesInDir(repoRoot: string, relDir: string): string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(join(repoRoot, relDir), {
    withFileTypes: true,
  })) {
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      collected.push(...collectShellFilesInDir(repoRoot, childRel));
    } else if (isNamedShellFile(childRel)) {
      collected.push(childRel);
    }
  }
  return collected;
}

export function collectInstalledShellFiles(ctx: CommandGuardContext): string[] {
  const files = new Set<string>();
  for (const entry of ctx.linkEntries) {
    const fullPath = join(ctx.repoRoot, entry.source);
    if (!existsSync(fullPath)) continue;
    const stats = statSync(fullPath);
    if (stats.isFile() && isNamedShellFile(entry.source)) {
      files.add(entry.source);
    } else if (stats.isDirectory() && entry.source.startsWith("config/")) {
      for (const found of collectShellFilesInDir(ctx.repoRoot, entry.source)) {
        files.add(found);
      }
    }
  }
  if (existsSync(join(ctx.repoRoot, "alias"))) {
    files.add("alias");
  }
  return [...files].sort();
}
