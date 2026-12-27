import {
  getCommandWords,
  normalizeExecutableName,
} from "../git-safety/shell-tokenizer";
import {
  isTrackedCommandHead,
  SHELL_INTERPRETERS,
  type ShellBindings,
} from "./merge-bindings";
import { ghReadsStdinAsRequest } from "./merge-gh-args";

const WRAPPED_HEREDOC_RUNNERS = new Set<string>([
  ...SHELL_INTERPRETERS,
  "eval",
  "source",
  ".",
  "ssh",
  "xargs",
  "env",
  "sudo",
  "exec",
  "timeout",
  "nohup",
  "time",
  "command",
  "builtin",
]);

const HEREDOC_EXEC_PROGRAMS = new Set<string>([
  ...WRAPPED_HEREDOC_RUNNERS,
  "gh",
  "ghh",
]);

const QUOTED_ARG_EXEC_PROGRAMS = new Set<string>([
  ...HEREDOC_EXEC_PROGRAMS,
  "watch",
  "script",
  "parallel",
  "nice",
  "chronic",
  "stdbuf",
  "chrt",
  "ionice",
  "setsid",
]);

const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const TIMEOUT_OPTIONS_WITH_VALUE = new Set([
  "-k",
  "--kill-after",
  "-s",
  "--signal",
]);
const ENV_ASSIGN_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isPipeExecTarget(
  pipelineTail: readonly string[],
  bindings: ShellBindings,
): boolean {
  for (const stage of pipelineTail) {
    const { words, cmdIndex, head } = getCommandWords(stage);
    const exe = normalizeExecutableName(head);
    if (exe !== null && WRAPPED_HEREDOC_RUNNERS.has(exe)) return true;
    if (ghReadsStdinAsRequest(stage)) return true;
    if (isTrackedCommandHead(words, cmdIndex, bindings)) return true;
  }
  return false;
}

export function isShellStdinRunner(
  words: readonly string[],
  cmdIndex: number,
  pipelineTail: readonly string[],
  bindings: ShellBindings,
): boolean {
  const exe = normalizeExecutableName(words[cmdIndex] ?? null);
  if (exe !== null && exe !== "xargs" && WRAPPED_HEREDOC_RUNNERS.has(exe)) {
    return true;
  }
  for (const stage of pipelineTail) {
    const stageCmd = getCommandWords(stage);
    const stageExe = normalizeExecutableName(stageCmd.head);
    if (
      stageExe !== null &&
      stageExe !== "xargs" &&
      WRAPPED_HEREDOC_RUNNERS.has(stageExe)
    ) {
      return true;
    }
    if (isTrackedCommandHead(stageCmd.words, stageCmd.cmdIndex, bindings)) {
      return true;
    }
  }
  return false;
}

export function isArgumentRunnerProgram(
  exe: string,
  args: readonly string[],
): boolean {
  if (exe === "gh" || exe === "ghh") return false;
  if (QUOTED_ARG_EXEC_PROGRAMS.has(exe)) return true;
  return exe === "find" && args.some((arg) => FIND_EXEC_FLAGS.has(arg));
}

export function isHeredocExecConsumer(
  words: readonly string[],
  cmdIndex: number,
  pipelineTail: readonly string[],
  bindings: ShellBindings,
): boolean {
  const exe = normalizeExecutableName(words[cmdIndex] ?? null);
  if (exe !== null && HEREDOC_EXEC_PROGRAMS.has(exe)) return true;
  if (isTrackedCommandHead(words, cmdIndex, bindings)) return true;
  return isPipeExecTarget(pipelineTail, bindings);
}

export function isWrappedHeredocRunner(
  words: readonly string[],
  cmdIndex: number,
  pipelineTail: readonly string[],
  bindings: ShellBindings,
): boolean {
  const exe = normalizeExecutableName(words[cmdIndex] ?? null);
  if (exe !== null && WRAPPED_HEREDOC_RUNNERS.has(exe)) return true;
  return isPipeExecTarget(pipelineTail, bindings);
}

export function isQuotedArgExecProgram(
  words: readonly string[],
  cmdIndex: number,
  pipelineTail: readonly string[],
  bindings: ShellBindings,
): boolean {
  const exe = normalizeExecutableName(words[cmdIndex] ?? null);
  if (exe !== null && QUOTED_ARG_EXEC_PROGRAMS.has(exe)) return true;
  if (exe === "find") {
    const args = words.slice(cmdIndex + 1);
    if (args.some((arg) => FIND_EXEC_FLAGS.has(arg))) return true;
  }
  if (isTrackedCommandHead(words, cmdIndex, bindings)) return true;
  return isPipeExecTarget(pipelineTail, bindings);
}

function skipQuotedSpan(text: string, start: number): number {
  const ch = text[start] ?? "";
  if (ch === "'" || (ch === "$" && text[start + 1] === "'")) {
    let i = ch === "$" ? start + 2 : start + 1;
    const escapes = ch === "$";
    while (i < text.length) {
      if (escapes && text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (text[i] === "'") return i + 1;
      i++;
    }
    return text.length;
  }
  if (ch === '"') {
    let i = start + 1;
    while (i < text.length) {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (text[i] === '"') return i + 1;
      i++;
    }
    return text.length;
  }
  return start;
}

function scanWordEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) break;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || (ch === "$" && text[i + 1] === "'")) {
      i = skipQuotedSpan(text, i);
      continue;
    }
    i++;
  }
  return i;
}

function stripQuotedSpans(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\" && i + 1 < text.length) {
      out += ch + (text[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || (ch === "$" && text[i + 1] === "'")) {
      out += " ";
      i = skipQuotedSpan(text, i);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function stripQuotedArgumentText(segmentText: string): string {
  let pos = 0;
  let headPrefix = "";

  while (pos < segmentText.length) {
    const wsStart = pos;
    while (pos < segmentText.length && /\s/.test(segmentText[pos] ?? "")) {
      pos++;
    }
    headPrefix += segmentText.slice(wsStart, pos);
    if (pos >= segmentText.length) return headPrefix;

    const wordEnd = scanWordEnd(segmentText, pos);
    const rawWord = segmentText.slice(pos, wordEnd);
    if (ENV_ASSIGN_PREFIX.test(rawWord)) {
      headPrefix += stripQuotedSpans(rawWord);
      pos = wordEnd;
      continue;
    }
    headPrefix += rawWord;
    pos = wordEnd;
    break;
  }

  return headPrefix + stripQuotedSpans(segmentText.slice(pos));
}

function sliceSegmentAfterWordCount(
  segmentText: string,
  skipCount: number,
): string | null {
  let pos = 0;
  let seen = 0;
  while (pos < segmentText.length) {
    while (pos < segmentText.length && /\s/.test(segmentText[pos] ?? "")) {
      pos++;
    }
    if (pos >= segmentText.length) return null;
    if (seen === skipCount) {
      const rest = segmentText.slice(pos).trim();
      return rest.length > 0 ? rest : null;
    }
    pos = scanWordEnd(segmentText, pos);
    seen++;
  }
  return null;
}

function extractExecCommand(
  args: readonly string[],
  cmdIndex: number,
  segmentText: string,
): string | null {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "-a") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  if (i >= args.length) return null;
  return sliceSegmentAfterWordCount(segmentText, cmdIndex + 1 + i);
}

function extractTimeoutCommand(
  args: readonly string[],
  cmdIndex: number,
  segmentText: string,
): string | null {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      i++;
      break;
    }
    if (
      !arg.includes("=") &&
      TIMEOUT_OPTIONS_WITH_VALUE.has(arg) &&
      i + 1 < args.length
    ) {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  const commandArgIndex = i + 1;
  if (commandArgIndex >= args.length) return null;
  return sliceSegmentAfterWordCount(
    segmentText,
    cmdIndex + 1 + commandArgIndex,
  );
}

function extractScriptDashCCommand(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-c" || arg === "--command") {
      const next = args[i + 1];
      return next && next.trim().length > 0 ? next : null;
    }
    if (arg.startsWith("--command=")) {
      const value = arg.slice("--command=".length).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function extractFindExecCommand(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!FIND_EXEC_FLAGS.has(arg)) continue;
    const collected: string[] = [];
    for (let j = i + 1; j < args.length; j++) {
      const token = args[j] ?? "";
      if (token === ";" || token === "+") break;
      collected.push(token);
    }
    if (collected.length > 0) {
      return collected
        .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
        .join(" ");
    }
  }
  return null;
}

export function extractAdditionalWrappedCommand(
  exe: string,
  args: readonly string[],
  cmdIndex: number,
  segmentText: string,
): string | null {
  if (exe === "exec") {
    return extractExecCommand(args, cmdIndex, segmentText);
  }
  if (exe === "timeout") {
    return extractTimeoutCommand(args, cmdIndex, segmentText);
  }
  if (exe === "script") {
    return extractScriptDashCCommand(args);
  }
  if (exe === "find") {
    return extractFindExecCommand(args);
  }
  return null;
}
