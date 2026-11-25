const shellLeadKeywords = new Set([
  "!",
  "builtin",
  "command",
  "do",
  "done",
  "elif",
  "else",
  "exec",
  "fi",
  "for",
  "if",
  "then",
  "until",
  "while",
]);

const inlineShellCPattern =
  /\b(?:bash|sh|zsh)\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c[a-zA-Z]*\s+/g;
const envAssignmentPattern = /^[A-Za-z_][A-Za-z0-9_]*=/;

function shellControlOperatorWidth(text: string, index: number): number {
  const ch = text[index];
  const next = text[index + 1];
  if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) return 2;
  if (ch === ";" || ch === "|" || ch === "\n") return 1;
  return 0;
}

type SplitState = {
  readonly segments: string[];
  current: string;
  quote: "'" | '"' | null;
};

function stepShellSplit(
  script: string,
  index: number,
  state: SplitState,
): number {
  const ch = script[index] ?? "";
  if (ch === "\\" && state.quote !== "'") {
    state.current += ch + (script[index + 1] ?? "");
    return index + 1;
  }
  if (state.quote !== null) {
    state.current += ch;
    if (ch === state.quote) state.quote = null;
    return index;
  }
  if (ch === "'" || ch === '"') {
    state.quote = ch;
    state.current += ch;
    return index;
  }
  const width = shellControlOperatorWidth(script, index);
  if (width > 0) {
    state.segments.push(state.current);
    state.current = "";
    return index + width - 1;
  }
  state.current += ch;
  return index;
}

export function splitShellCommands(script: string): string[] {
  const state: SplitState = { segments: [], current: "", quote: null };
  for (let index = 0; index < script.length; index += 1) {
    index = stepShellSplit(script, index, state);
  }
  if (state.current.length > 0) state.segments.push(state.current);
  return state.segments;
}

function readQuotedSegment(text: string, start: number, quote: string): string {
  let result = "";
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index] ?? "";
    if (ch === "\\" && quote === '"' && index + 1 < text.length) {
      result += text[index + 1] ?? "";
      index += 1;
    } else if (ch === quote) {
      return result;
    } else {
      result += ch;
    }
  }
  return result;
}

export function extractInlineShellScripts(text: string): string[] {
  const scripts: string[] = [];
  for (const match of text.matchAll(inlineShellCPattern)) {
    const start = match.index + match[0].length;
    const opener = text[start];
    if (opener === "'" || opener === '"') {
      scripts.push(readQuotedSegment(text, start + 1, opener));
    } else {
      const token = /^([^\s;&|]+)/.exec(text.slice(start))?.[1];
      if (token !== undefined) scripts.push(token);
    }
  }
  return scripts;
}

export function stripOuterQuotes(token: string): string {
  const isDouble = token.startsWith('"') && token.endsWith('"');
  const isSingle = token.startsWith("'") && token.endsWith("'");
  return isDouble || isSingle ? token.slice(1, -1) : token;
}

export function extractLeadingTokens(segment: string): string[] {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let start = 0;
  while (start < tokens.length) {
    const token = tokens[start] ?? "";
    if (!shellLeadKeywords.has(token) && !envAssignmentPattern.test(token)) {
      break;
    }
    start += 1;
  }
  return tokens.slice(start);
}
