export type ShellSourceDirective = {
  readonly rawTarget: string;
  readonly guarded: boolean;
};

export type ResolvedShellSource =
  | { readonly resolved: string; readonly unresolved: false }
  | { readonly resolved: null; readonly unresolved: true };

const guardConditionPattern =
  /(?:^|[;&|]\s*)(?:\[\[?\s*-[fres]\s+[^\]]+\]\]?|if\s+\[\[?\s*-[fres]\s+[^\]]+\]\]?)/;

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

function stripInlineComment(line: string): string {
  const state = createQuoteState();
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index] ?? "";
    if (stepQuoteState(state, ch)) continue;
    if (
      ch === "#" &&
      isUnquoted(state) &&
      (index === 0 || /\s/.test(line[index - 1] ?? ""))
    ) {
      return line.slice(0, index);
    }
  }
  return line;
}

function separatorWidth(line: string, index: number): number {
  const ch = line[index] ?? "";
  const next = line[index + 1] ?? "";
  if (ch === ";") return 1;
  if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) return 2;
  return 0;
}

function splitShellSegments(line: string): readonly string[] {
  const segments: string[] = [];
  const state = createQuoteState();
  let current = "";
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index] ?? "";
    const width = isUnquoted(state) ? separatorWidth(line, index) : 0;
    if (width > 0) {
      segments.push(current);
      current = "";
      index += width - 1;
      continue;
    }
    stepQuoteState(state, ch);
    current += ch;
  }
  if (current.length > 0) segments.push(current);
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

function tokenizeFirstTwoWords(segment: string): readonly string[] {
  const tokens: string[] = [];
  const trimmed = segment.trim();
  let index = 0;
  while (index < trimmed.length && tokens.length < 2) {
    while (index < trimmed.length && /\s/.test(trimmed[index] ?? "")) {
      index += 1;
    }
    if (index >= trimmed.length) break;
    const { word, nextIndex } = readNextWord(trimmed, index);
    tokens.push(word);
    index = nextIndex;
  }
  return tokens;
}

export function extractShellSourceTargets(
  line: string,
): readonly ShellSourceDirective[] {
  const withoutComment = stripInlineComment(line);
  if (withoutComment.trim().length === 0) return [];
  const guarded = guardConditionPattern.test(withoutComment);
  const directives: ShellSourceDirective[] = [];
  for (const rawSegment of splitShellSegments(withoutComment)) {
    const cleaned = rawSegment.trim().replace(/^(?:then|else|do)\s+/, "");
    const [cmd, target] = tokenizeFirstTwoWords(cleaned);
    if (
      (cmd === "source" || cmd === ".") &&
      target !== undefined &&
      target.length > 0
    ) {
      directives.push({ rawTarget: target, guarded });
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
