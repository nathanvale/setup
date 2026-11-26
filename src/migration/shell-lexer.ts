export type LogicalShellLine = {
  readonly text: string;
  readonly lineNumber: number;
};

export type ShellSeparator = ";" | "&&" | "||" | "|" | "&" | null;

export type ShellSegment = {
  readonly text: string;
  readonly separatorAfter: ShellSeparator;
};

type QuoteState = {
  inSingle: boolean;
  inDouble: boolean;
  escaped: boolean;
};

type NonSpaceToken = {
  readonly ch: string;
  readonly index: number;
  readonly unquoted: boolean;
};

type LineContinuation =
  | { readonly kind: "backslash" }
  | { readonly kind: "operator"; readonly codePart: string }
  | { readonly kind: "none"; readonly codePart: string };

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

function isWordBoundary(line: string, index: number): boolean {
  return (
    index < 0 || index >= line.length || /[\s;&|(){}]/.test(line[index] ?? "")
  );
}

function isCommentStart(
  line: string,
  index: number,
  state: QuoteState,
): boolean {
  return (
    line[index] === "#" && isUnquoted(state) && isWordBoundary(line, index - 1)
  );
}

function endsWithContinuingOperator(
  prev: NonSpaceToken | null,
  last: NonSpaceToken | null,
): boolean {
  if (last === null || !last.unquoted) return false;
  if (last.ch === "|") {
    return !(prev !== null && prev.index === last.index - 1 && prev.ch === ">");
  }
  if (last.ch === "&") {
    return (
      prev !== null &&
      prev.unquoted &&
      prev.ch === "&" &&
      prev.index === last.index - 1
    );
  }
  return false;
}

type LineScanStep =
  | { readonly kind: "backslash" }
  | { readonly kind: "comment"; readonly index: number }
  | { readonly kind: "token"; readonly token: NonSpaceToken }
  | { readonly kind: "continue" };

function stepLineScan(
  line: string,
  index: number,
  state: QuoteState,
): LineScanStep {
  const ch = line[index] ?? "";
  if (state.escaped) {
    state.escaped = false;
    return { kind: "continue" };
  }
  if (ch === "\\" && !state.inSingle) {
    if (index === line.length - 1) return { kind: "backslash" };
    state.escaped = true;
    return { kind: "continue" };
  }
  if (isCommentStart(line, index, state)) {
    return { kind: "comment", index };
  }
  const wasUnquoted = isUnquoted(state);
  const toggled = stepQuoteState(state, ch);
  if (!/\s/.test(ch)) {
    return {
      kind: "token",
      token: { ch, index, unquoted: wasUnquoted && !toggled },
    };
  }
  return { kind: "continue" };
}

function inspectLineContinuation(
  line: string,
  state: QuoteState,
): LineContinuation {
  let commentIndex: number | null = null;
  let prevToken: NonSpaceToken | null = null;
  let lastToken: NonSpaceToken | null = null;

  for (let index = 0; index < line.length; index += 1) {
    const step = stepLineScan(line, index, state);
    if (step.kind === "backslash") return { kind: "backslash" };
    if (step.kind === "comment") {
      commentIndex = step.index;
      break;
    }
    if (step.kind === "token") {
      prevToken = lastToken;
      lastToken = step.token;
    }
  }

  const codePart = commentIndex === null ? line : line.slice(0, commentIndex);
  if (isUnquoted(state) && endsWithContinuingOperator(prevToken, lastToken)) {
    return { kind: "operator", codePart };
  }
  return { kind: "none", codePart };
}

export function joinLogicalShellLines(
  content: string,
): readonly LogicalShellLine[] {
  const physicalLines = content.split("\n");
  const logical: LogicalShellLine[] = [];
  let buffer = "";
  let startLine = 1;
  let inOperatorContinuation = false;
  let state = createQuoteState();

  for (let index = 0; index < physicalLines.length; index += 1) {
    const raw = (physicalLines[index] ?? "").replace(/\r$/, "");
    if (buffer.length === 0) startLine = index + 1;
    const continuation = inspectLineContinuation(raw, state);
    if (continuation.kind === "backslash") {
      buffer += raw.slice(0, -1);
      continue;
    }
    if (continuation.kind === "operator") {
      buffer += `${continuation.codePart} `;
      inOperatorContinuation = true;
      continue;
    }
    if (inOperatorContinuation && continuation.codePart.trim().length === 0) {
      continue;
    }
    logical.push({ text: buffer + raw, lineNumber: startLine });
    buffer = "";
    inOperatorContinuation = false;
    state = createQuoteState();
  }
  if (buffer.length > 0) {
    logical.push({ text: buffer, lineNumber: startLine });
  }
  return logical;
}

export function stripInlineComment(line: string): string {
  const state = createQuoteState();
  for (let index = 0; index < line.length; index += 1) {
    if (isCommentStart(line, index, state)) {
      return line.slice(0, index);
    }
    stepQuoteState(state, line[index] ?? "");
  }
  return line;
}

function matchesDoubleBracketToken(
  line: string,
  index: number,
  token: "[[" | "]]",
): boolean {
  return (
    line.startsWith(token, index) &&
    isWordBoundary(line, index - 1) &&
    isWordBoundary(line, index + 2)
  );
}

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

type SegmentScanAction =
  | { readonly kind: "bracket"; readonly delta: 1 | -1; readonly text: string }
  | {
      readonly kind: "separator";
      readonly separator: Exclude<ShellSeparator, null>;
      readonly width: number;
    }
  | { readonly kind: "char" };

function inspectSegmentBoundary(
  line: string,
  index: number,
  doubleBracketDepth: number,
): SegmentScanAction {
  if (matchesDoubleBracketToken(line, index, "[[")) {
    return { kind: "bracket", delta: 1, text: "[[" };
  }
  if (doubleBracketDepth > 0 && matchesDoubleBracketToken(line, index, "]]")) {
    return { kind: "bracket", delta: -1, text: "]]" };
  }
  if (doubleBracketDepth === 0) {
    const sep = readSeparator(line, index);
    if (sep !== null) {
      return {
        kind: "separator",
        separator: sep.separator,
        width: sep.width,
      };
    }
  }
  return { kind: "char" };
}

export function splitShellSegments(line: string): readonly ShellSegment[] {
  const segments: ShellSegment[] = [];
  const state = createQuoteState();
  let current = "";
  let doubleBracketDepth = 0;

  for (let index = 0; index < line.length; index += 1) {
    if (isUnquoted(state)) {
      const action = inspectSegmentBoundary(line, index, doubleBracketDepth);
      if (action.kind === "bracket") {
        doubleBracketDepth += action.delta;
        current += action.text;
        index += 1;
        continue;
      }
      if (action.kind === "separator") {
        segments.push({ text: current, separatorAfter: action.separator });
        current = "";
        index += action.width - 1;
        continue;
      }
    }
    const ch = line[index] ?? "";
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

export function tokenizeSegmentWords(segment: string): readonly string[] {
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
