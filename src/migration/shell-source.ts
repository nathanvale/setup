import {
  joinLogicalShellLines,
  type ShellSegment,
  splitShellSegments,
  stripInlineComment,
  tokenizeSegmentWords,
} from "./shell-lexer.ts";

export type ShellSourceDirective = {
  readonly rawTarget: string;
  readonly lineNumber: number;
  readonly guardedTargets: readonly string[];
};

export type ResolvedShellSource =
  | { readonly resolved: string; readonly unresolved: false }
  | { readonly resolved: null; readonly unresolved: true };

type IfFrame = {
  phase: "condition" | "body";
  readonly guardedPaths: Set<string>;
};

const leadingCommandPrefixes = new Set([
  "do",
  "while",
  "until",
  "{",
  "!",
  "builtin",
]);

const guardLeadingPrefixes = new Set(["do", "while", "until", "{"]);

const fileTestFlags = new Set(["-r", "-f", "-e", "-s"]);

const guardOperatorPredecessors = new Set([
  "[",
  "[[",
  "test",
  "&&",
  "||",
  "-a",
  "-o",
  "(",
]);

const nonTargetGuardWords = new Set(["]", "]]", "&&", "||", "-a", "-o", ")"]);

function extractSourceTargetFromWords(words: readonly string[]): string | null {
  let cursor = 0;
  while (
    cursor < words.length &&
    leadingCommandPrefixes.has(words[cursor] ?? "")
  ) {
    cursor += 1;
  }
  const command = words[cursor];
  const target = words[cursor + 1];
  if (command !== "source" && command !== ".") return null;
  return target !== undefined && target.length > 0 ? target : null;
}

function readFileTestTargetAt(
  words: readonly string[],
  index: number,
): string | null {
  const word = words[index] ?? "";
  if (!fileTestFlags.has(word)) return null;
  if (!guardOperatorPredecessors.has(words[index - 1] ?? "")) return null;
  const candidate = words[index + 1];
  if (
    candidate === undefined ||
    candidate.length === 0 ||
    nonTargetGuardWords.has(candidate)
  ) {
    return null;
  }
  return candidate;
}

function findGuardOpenerIndex(words: readonly string[]): number {
  let cursor = 0;
  while (
    cursor < words.length &&
    guardLeadingPrefixes.has(words[cursor] ?? "")
  ) {
    cursor += 1;
  }
  return cursor;
}

function extractGuardedPathsFromWords(
  words: readonly string[],
): readonly string[] {
  const cursor = findGuardOpenerIndex(words);
  const opener = words[cursor];
  if (opener !== "[[" && opener !== "[" && opener !== "test") return [];
  const closer = opener === "[[" ? "]]" : opener === "[" ? "]" : null;

  const guarded: string[] = [];
  for (let index = cursor + 1; index < words.length; index += 1) {
    if (closer !== null && words[index] === closer) break;
    const candidate = readFileTestTargetAt(words, index);
    if (candidate !== null) {
      guarded.push(candidate);
      index += 1;
    }
  }
  return guarded;
}

function applyIfKeyword(word: string | undefined, ifStack: IfFrame[]): boolean {
  if (word === "if") {
    ifStack.push({ phase: "condition", guardedPaths: new Set() });
    return true;
  }
  if (word === "elif") {
    if (ifStack.length > 0) ifStack.pop();
    ifStack.push({ phase: "condition", guardedPaths: new Set() });
    return true;
  }
  if (word === "then") {
    const top = ifStack[ifStack.length - 1];
    if (top !== undefined) top.phase = "body";
    return true;
  }
  if (word === "else") {
    if (ifStack.length > 0) ifStack.pop();
    ifStack.push({ phase: "body", guardedPaths: new Set() });
    return true;
  }
  if (word === "fi") {
    ifStack.pop();
    return true;
  }
  return false;
}

function advanceIfStackKeywords(
  words: readonly string[],
  ifStack: IfFrame[],
): number {
  let cursor = 0;
  while (cursor < words.length && applyIfKeyword(words[cursor], ifStack)) {
    cursor += 1;
  }
  return cursor;
}

function collectActiveGuards(
  andGuardedPaths: ReadonlySet<string>,
  ifStack: readonly IfFrame[],
): readonly string[] {
  const active = new Set<string>(andGuardedPaths);
  for (const frame of ifStack) {
    if (frame.phase !== "body") continue;
    for (const guardedPath of frame.guardedPaths) {
      active.add(guardedPath);
    }
  }
  return [...active];
}

function addAllToSet(target: Set<string>, values: readonly string[]): void {
  for (const value of values) target.add(value);
}

function processShellSegment(
  segment: ShellSegment,
  lineNumber: number,
  ifStack: IfFrame[],
  andGuardedPaths: Set<string>,
  directives: ShellSourceDirective[],
): Set<string> {
  const words = tokenizeSegmentWords(segment.text);
  const cursor = advanceIfStackKeywords(words, ifStack);
  const restWords = words.slice(cursor);

  const target = extractSourceTargetFromWords(restWords);
  if (target !== null) {
    directives.push({
      rawTarget: target,
      lineNumber,
      guardedTargets: collectActiveGuards(andGuardedPaths, ifStack),
    });
  }

  const segmentGuards = extractGuardedPathsFromWords(restWords);
  const topFrame = ifStack[ifStack.length - 1];
  if (topFrame !== undefined && topFrame.phase === "condition") {
    addAllToSet(topFrame.guardedPaths, segmentGuards);
  }

  if (segment.separatorAfter !== "&&") return new Set<string>();
  addAllToSet(andGuardedPaths, segmentGuards);
  return andGuardedPaths;
}

export function extractShellSourceDirectives(
  content: string,
): readonly ShellSourceDirective[] {
  const directives: ShellSourceDirective[] = [];
  const ifStack: IfFrame[] = [];

  for (const logicalLine of joinLogicalShellLines(content)) {
    const withoutComment = stripInlineComment(logicalLine.text);
    if (withoutComment.trim().length === 0) continue;
    let andGuardedPaths = new Set<string>();
    for (const segment of splitShellSegments(withoutComment)) {
      andGuardedPaths = processShellSegment(
        segment,
        logicalLine.lineNumber,
        ifStack,
        andGuardedPaths,
        directives,
      );
    }
  }
  return directives;
}

export function resolveShellSourceExpression(
  rawTarget: string,
  home: string,
): ResolvedShellSource {
  const cleanHome = home.length > 1 ? home.replace(/\/+$/, "") : home;
  let expanded = rawTarget;
  if (expanded === "~") {
    expanded = cleanHome;
  } else if (expanded.startsWith("~/")) {
    expanded = `${cleanHome}/${expanded.slice(2)}`;
  }
  expanded = expanded.replaceAll("${HOME}", cleanHome);
  expanded = expanded.replace(/\$HOME(?=$|[/\s:])/g, cleanHome);
  if (
    expanded.includes("$") ||
    expanded.includes("`") ||
    expanded.startsWith("~")
  ) {
    return { resolved: null, unresolved: true };
  }
  return { resolved: expanded, unresolved: false };
}
