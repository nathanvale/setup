export type ShellSourceDirective = {
  readonly rawTarget: string;
  readonly guarded: boolean;
};

export type LogicalShellLine = {
  readonly text: string;
  readonly lineNumber: number;
};

export type ResolvedShellSource =
  | { readonly resolved: string; readonly unresolved: false }
  | { readonly resolved: null; readonly unresolved: true };

const fileGuardPattern =
  /^(?:(?:if|elif|then|else|do|\{)\s+)*(?:\[\[?\s*-[fres]\s+[^\]]+\]\]?|test\s+-[fres]\s+\S+)/;

const ifBranchResetPattern = /^(?:else|elif|fi)(?:\s|$)/;

const leadingShellPrefixes = new Set([
  "if",
  "elif",
  "then",
  "else",
  "do",
  "while",
  "until",
  "{",
  "!",
  "builtin",
]);

type QuoteState = {
  inSingle: boolean;
  inDouble: boolean;
  escaped: boolean;
};

function createQuoteState(): QuoteState {
  return { inSingle: false, inDouble: false, escaped: false };
}

function isUnquoted(state: QuoteState): boolean {
  return !state.inSingle && !state.inDouble && !state.escaped;
}

function stepQuoteState(state: QuoteState, ch: string): boolean {
  if (state.escaped) {
    state.escaped = false;
    return true;
  }
  if (ch === "\\" && !state.inSingle) {
    state.escaped = true;
    return true;
  }
  if (ch === "'" && !state.inDouble) {
    state.inSingle = !state.inSingle;
    return true;
  }
  if (ch === '"' && !state.inSingle) {
    state.inDouble = !state.inDouble;
    return true;
  }
  return false;
}

function isCommentStart(
  line: string,
  index: number,
  state: QuoteState,
): boolean {
  return (
    line[index] === "#" &&
    isUnquoted(state) &&
    (index === 0 || /[\s;&|(){}]/.test(line[index - 1] ?? ""))
  );
}

function lineEndsWithContinuation(line: string, state: QuoteState): boolean {
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index] ?? "";
    if (state.escaped) {
      state.escaped = false;
      continue;
    }
    if (ch === "\\" && !state.inSingle) {
      if (index === line.length - 1) return true;
      state.escaped = true;
      continue;
    }
    if (isCommentStart(line, index, state)) return false;
    stepQuoteState(state, ch);
  }
  return false;
}

export function joinLogicalShellLines(
  content: string,
): readonly LogicalShellLine[] {
  const physicalLines = content.split("\n");
  const logical: LogicalShellLine[] = [];
  let buffer = "";
  let startLine = 1;
  let state = createQuoteState();

  for (let index = 0; index < physicalLines.length; index += 1) {
    const raw = (physicalLines[index] ?? "").replace(/\r$/, "");
    if (buffer.length === 0) startLine = index + 1;
    if (lineEndsWithContinuation(raw, state)) {
      buffer += raw.slice(0, -1);
      continue;
    }
    logical.push({ text: buffer + raw, lineNumber: startLine });
    buffer = "";
    state = createQuoteState();
  }
  if (buffer.length > 0) {
    logical.push({ text: buffer, lineNumber: startLine });
  }
  return logical;
}

function stripInlineComment(line: string): string {
  const state = createQuoteState();
  for (let index = 0; index < line.length; index += 1) {
    if (isCommentStart(line, index, state)) {
      return line.slice(0, index);
    }
    stepQuoteState(state, line[index] ?? "");
  }
  return line;
}

type ShellSeparator = ";" | "&&" | "||" | "|" | "&" | null;

type ShellSegment = {
  readonly text: string;
  readonly separatorAfter: ShellSeparator;
};

function readSeparator(
  line: string,
  index: number,
): {
  readonly separator: Exclude<ShellSeparator, null>;
  readonly width: number;
} | null {
  const ch = line[index] ?? "";
  const next = line[index + 1] ?? "";
  if (ch === ";") return { separator: ";", width: 1 };
  if (ch === "&" && next === "&") return { separator: "&&", width: 2 };
  if (ch === "|" && next === "|") return { separator: "||", width: 2 };
  if (ch === "|") return { separator: "|", width: 1 };
  if (ch === "&") {
    const prev = line[index - 1] ?? "";
    if (prev !== ">" && prev !== "<" && next !== ">") {
      return { separator: "&", width: 1 };
    }
  }
  return null;
}

function splitShellSegments(line: string): readonly ShellSegment[] {
  const segments: ShellSegment[] = [];
  const state = createQuoteState();
  let current = "";
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index] ?? "";
    const sep = isUnquoted(state) ? readSeparator(line, index) : null;
    if (sep !== null) {
      segments.push({ text: current, separatorAfter: sep.separator });
      current = "";
      index += sep.width - 1;
      continue;
    }
    stepQuoteState(state, ch);
    current += ch;
  }
  if (current.length > 0) {
    segments.push({ text: current, separatorAfter: null });
  }
  return segments;
}

function readNextWord(
  text: string,
  startIndex: number,
): { readonly word: string; readonly nextIndex: number } {
  const state = createQuoteState();
  let index = startIndex;
  let token = "";
  while (index < text.length) {
    const ch = text[index] ?? "";
    if (isUnquoted(state) && /\s/.test(ch)) break;
    if (state.escaped) {
      token += ch;
      state.escaped = false;
      index += 1;
      continue;
    }
    if (!stepQuoteState(state, ch)) {
      token += ch;
    }
    index += 1;
  }
  return { word: token, nextIndex: index };
}

function stripGroupingParens(text: string): string {
  let trimmed = text.trim();
  while (trimmed.startsWith("(")) {
    trimmed = trimmed.slice(1).trim();
    if (trimmed.endsWith(")")) {
      trimmed = trimmed.slice(0, -1).trim();
    }
  }
  return trimmed;
}

function skipWhitespace(text: string, startIndex: number): number {
  let index = startIndex;
  while (index < text.length && /\s/.test(text[index] ?? "")) {
    index += 1;
  }
  return index;
}

function tokenizeSegmentWords(segment: string): readonly string[] {
  const trimmed = stripGroupingParens(segment);
  const words: string[] = [];
  let index = 0;
  while (index < trimmed.length) {
    index = skipWhitespace(trimmed, index);
    if (index >= trimmed.length) break;
    const { word, nextIndex } = readNextWord(trimmed, index);
    words.push(word);
    index = nextIndex;
  }
  return words;
}

function extractSourceTargetFromSegment(segment: string): string | null {
  const words = tokenizeSegmentWords(segment);
  let cursor = 0;
  while (
    cursor < words.length &&
    leadingShellPrefixes.has(words[cursor] ?? "")
  ) {
    cursor += 1;
  }
  const command = words[cursor];
  const target = words[cursor + 1];
  if (command !== "source" && command !== ".") return null;
  return target !== undefined && target.length > 0 ? target : null;
}

export function extractShellSourceTargets(
  line: string,
): readonly ShellSourceDirective[] {
  const withoutComment = stripInlineComment(line);
  if (withoutComment.trim().length === 0) return [];
  const directives: ShellSourceDirective[] = [];
  let andGuarded = false;
  let ifGuarded = false;

  for (const segment of splitShellSegments(withoutComment)) {
    const trimmed = stripGroupingParens(segment.text);
    if (ifBranchResetPattern.test(trimmed)) {
      ifGuarded = false;
    }
    const target = extractSourceTargetFromSegment(trimmed);
    if (target !== null) {
      directives.push({
        rawTarget: target,
        guarded: andGuarded || ifGuarded,
      });
    }
    const isGuard = fileGuardPattern.test(trimmed);
    if (/^(?:if|elif)\s+/.test(trimmed) && isGuard) {
      ifGuarded = true;
    }
    andGuarded =
      segment.separatorAfter === "&&" ? andGuarded || isGuard : false;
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
