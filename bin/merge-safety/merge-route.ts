import {
  extractCommandSubstitutions,
  getCommandWords,
  normalizeExecutableName,
} from "../git-safety/shell-tokenizer";
import { extractGhArgs, isGhSendingInvocation } from "./merge-gh-args";
import { HTTP_CLIENT_EXECUTABLES } from "./merge-request";
import { parseShellStatements } from "./merge-shell";
import { isArgumentRunnerProgram } from "./merge-text";

const MAX_SCAN_DEPTH = 6;

const TEST_RUNNER_PROGRAMS = new Set([
  "vitest",
  "jest",
  "mocha",
  "ava",
  "tap",
  "playwright",
  "pytest",
]);

const LOCAL_TEXT_PROGRAMS = new Set([
  "cat",
  "ls",
  "head",
  "tail",
  "wc",
  "jq",
  "yq",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "echo",
  "printf",
  "read",
  "git",
  "diff",
  "sort",
  "uniq",
  "cut",
  "tr",
  "less",
  "more",
  "file",
  "stat",
  "tree",
  "fd",
  "find",
  "touch",
  "mkdir",
  "cp",
  "mv",
  "tee",
  ...TEST_RUNNER_PROGRAMS,
]);

function isTestScriptName(name: string | undefined): boolean {
  if (name === undefined) return false;
  return name === "test" || name.startsWith("test:");
}

function isLocalTextProgram(exe: string, args: readonly string[]): boolean {
  if (exe === "bun") {
    return (
      args[0] === "test" || (args[0] === "run" && isTestScriptName(args[1]))
    );
  }
  if (exe === "bunx" || exe === "npx") {
    const tool = normalizeExecutableName(args[0] ?? null);
    return tool !== null && TEST_RUNNER_PROGRAMS.has(tool);
  }
  return LOCAL_TEXT_PROGRAMS.has(exe);
}

function segmentMaySend(
  segmentText: string,
  functionNames: ReadonlySet<string>,
): boolean {
  const { words, cmdIndex, head } = getCommandWords(segmentText);
  if (cmdIndex < 0 || head === null) return false;
  if (head.startsWith("$") || functionNames.has(head)) return true;
  const exe = normalizeExecutableName(head);
  if (exe === null) return true;
  const args = words.slice(cmdIndex + 1);
  if (exe === "gh" || exe === "ghh") {
    const ghArgs = extractGhArgs(words, cmdIndex);
    return ghArgs === null || isGhSendingInvocation(ghArgs);
  }
  if (HTTP_CLIENT_EXECUTABLES.has(exe)) return true;
  if (isArgumentRunnerProgram(exe, args)) return true;
  return !isLocalTextProgram(exe, args);
}

function substitutionsMaySend(text: string, depth: number): boolean {
  return extractCommandSubstitutions(text).some((nested) =>
    commandMaySendAtDepth(nested, depth + 1),
  );
}

function commandMaySendAtDepth(command: string, depth: number): boolean {
  if (depth > MAX_SCAN_DEPTH) return true;
  const { statements, unbalanced } = parseShellStatements(command);
  if (unbalanced) return true;

  const functionNames = new Set<string>();
  for (const statement of statements) {
    if (statement.kind === "function-def") functionNames.add(statement.name);
  }

  for (const statement of statements) {
    if (statement.kind === "array-assign") {
      if (substitutionsMaySend(statement.rawElementsText, depth)) return true;
      continue;
    }
    const segments =
      statement.kind === "function-def"
        ? statement.bodySegments
        : [statement.segment];
    for (const segment of segments) {
      if (segmentMaySend(segment.text, functionNames)) return true;
      if (substitutionsMaySend(segment.text, depth)) return true;
      if (
        segment.expansionCommands.some((nested) =>
          commandMaySendAtDepth(nested, depth + 1),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export function commandMaySendToGitHub(command: string): boolean {
  return commandMaySendAtDepth(command, 0);
}
