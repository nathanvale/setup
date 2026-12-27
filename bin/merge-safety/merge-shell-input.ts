import {
  extractCommandSubstitutions,
  splitShellWords,
} from "../git-safety/shell-tokenizer";

export interface ShellInputBodies {
  readonly heredocs: ReadonlyMap<string, string>;
  readonly herestrings: ReadonlyMap<string, string>;
  readonly expansions: ReadonlyMap<string, readonly string[]>;
}

interface PendingHeredoc {
  readonly marker: string;
  readonly delimiter: string;
  readonly strip: boolean;
  readonly expands: boolean;
}

interface CommentStripState {
  readonly command: string;
  out: string;
  i: number;
  quote: "'" | '"' | "`" | null;
  braceDepth: number;
  parenDepth: number;
  pendingHeredocs: PendingHeredoc[];
  readonly heredocs: Map<string, string>;
  readonly herestrings: Map<string, string>;
  readonly expansions: Map<string, readonly string[]>;
  unterminatedHeredoc: boolean;
}

const HEREDOC_MARKER_PATTERN = /__MERGE_SAFETY_HEREDOC_(\d+)__/g;
const HERESTRING_MARKER_PATTERN = /__MERGE_SAFETY_HERESTRING_(\d+)__/g;
const HERESTRING_DELIM_PATTERN = /[\s;&|()<>\n]/;

function readHereStringWord(
  command: string,
  start: number,
): {
  readonly value: string;
  readonly raw: string;
  readonly next: number;
} | null {
  let pos = start;
  while (pos < command.length && (command[pos] === " " || command[pos] === "\t")) {
    pos++;
  }
  const wordStart = pos;
  let quote: "'" | '"' | null = null;
  while (pos < command.length) {
    const ch = command[pos] ?? "";
    if (quote !== null) {
      if (quote === '"' && ch === "\\" && pos + 1 < command.length) {
        pos += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      pos++;
      continue;
    }
    if (ch === "\\" && pos + 1 < command.length) {
      pos += 2;
      continue;
    }
    if (ch === "$" && command[pos + 1] === "'") {
      pos += 2;
      while (pos < command.length) {
        if (command[pos] === "\\" && pos + 1 < command.length) {
          pos += 2;
          continue;
        }
        if (command[pos] === "'") {
          pos++;
          break;
        }
        pos++;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      pos++;
      continue;
    }
    if (HERESTRING_DELIM_PATTERN.test(ch)) {
      break;
    }
    pos++;
  }
  if (pos === wordStart) return null;
  const raw = command.slice(wordStart, pos);
  const words = splitShellWords(raw);
  return { value: words[0] ?? raw, raw, next: pos };
}

function readHeredocDelimiter(
  command: string,
  start: number,
): {
  readonly delimiter: string;
  readonly strip: boolean;
  readonly expands: boolean;
  readonly next: number;
} | null {
  let pos = start;
  const strip = command[pos] === "-";
  if (strip) pos++;
  while (pos < command.length && command[pos] === " ") pos++;
  const ch = command[pos] ?? "";
  if (ch === "'" || ch === '"') {
    pos++;
    const delimStart = pos;
    while (pos < command.length && command[pos] !== ch) pos++;
    const delimiter = command.slice(delimStart, pos);
    if (pos < command.length) pos++;
    return delimiter.length > 0
      ? { delimiter, strip, expands: false, next: pos }
      : null;
  }
  if (ch === "\\") {
    pos++;
    const delimStart = pos;
    while (pos < command.length && /\S/.test(command[pos] ?? "")) pos++;
    const delimiter = command.slice(delimStart, pos);
    return delimiter.length > 0
      ? { delimiter, strip, expands: false, next: pos }
      : null;
  }
  const delimStart = pos;
  while (pos < command.length && /[A-Za-z0-9_]/.test(command[pos] ?? "")) pos++;
  const delimiter = command.slice(delimStart, pos);
  return delimiter.length > 0
    ? { delimiter, strip, expands: true, next: pos }
    : null;
}

function consumePendingHeredocs(state: CommentStripState): void {
  if (state.pendingHeredocs.length === 0) return;
  const { command } = state;
  state.out += "\n";
  state.i++;
  const queue = state.pendingHeredocs;
  state.pendingHeredocs = [];
  for (const heredoc of queue) {
    let body = "";
    let foundEnd = false;
    while (state.i < command.length) {
      const lineStart = state.i;
      while (state.i < command.length && command[state.i] !== "\n") state.i++;
      const rawLine = command.slice(lineStart, state.i);
      const compared = heredoc.strip ? rawLine.replace(/^\t+/, "") : rawLine;
      if (state.i < command.length) state.i++;
      if (compared === heredoc.delimiter) {
        foundEnd = true;
        break;
      }
      body += `${rawLine}\n`;
    }
    if (!foundEnd) {
      state.unterminatedHeredoc = true;
    }
    state.heredocs.set(heredoc.marker, body);
    if (heredoc.expands) {
      state.expansions.set(
        heredoc.marker,
        extractCommandSubstitutions(body.replace(/'/g, "\\'")),
      );
    }
  }
}

function isCommentBoundary(prev: string | undefined): boolean {
  return prev === undefined || /[\s;&|(){}]/.test(prev);
}

function stepNormalCommentStrip(state: CommentStripState): void {
  const { command } = state;
  const ch = command[state.i] ?? "";

  if (ch === "\\" && state.i + 1 < command.length) {
    if (command[state.i + 1] === "\n") {
      state.i += 2;
      return;
    }
    if (command[state.i + 1] === "\r" && command[state.i + 2] === "\n") {
      state.i += 3;
      return;
    }
    state.out += ch + (command[state.i + 1] ?? "");
    state.i += 2;
    return;
  }
  if (ch === "$" && command[state.i + 1] === "{") {
    state.braceDepth++;
    state.out += "${";
    state.i += 2;
    return;
  }
  if (state.braceDepth > 0) {
    if (ch === "{") state.braceDepth++;
    else if (ch === "}") state.braceDepth--;
    state.out += ch;
    state.i++;
    return;
  }
  if (ch === "$" && command[state.i + 1] === "(") {
    state.parenDepth++;
    state.out += "$(";
    state.i += 2;
    return;
  }
  if (state.parenDepth > 0) {
    if (ch === "(") state.parenDepth++;
    else if (ch === ")") state.parenDepth--;
    if (ch === "'" || ch === '"' || ch === "`") {
      state.quote = ch;
    }
    state.out += ch;
    state.i++;
    return;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    state.quote = ch;
    state.out += ch;
    state.i++;
    return;
  }
  if (
    ch === "<" &&
    command[state.i + 1] === "<" &&
    command[state.i + 2] === "<"
  ) {
    const parsed = readHereStringWord(command, state.i + 3);
    if (parsed !== null) {
      const marker = `__MERGE_SAFETY_HERESTRING_${state.herestrings.size}__`;
      state.herestrings.set(marker, parsed.value);
      state.expansions.set(marker, extractCommandSubstitutions(parsed.raw));
      state.out += ` ${marker} `;
      state.i = parsed.next;
      return;
    }
    state.out += "<<<";
    state.i += 3;
    return;
  }
  if (
    ch === "<" &&
    command[state.i + 1] === "<" &&
    command[state.i + 2] !== "<"
  ) {
    const parsed = readHeredocDelimiter(command, state.i + 2);
    if (parsed !== null) {
      const marker = `__MERGE_SAFETY_HEREDOC_${state.heredocs.size + state.pendingHeredocs.length}__`;
      state.pendingHeredocs.push({
        marker,
        delimiter: parsed.delimiter,
        strip: parsed.strip,
        expands: parsed.expands,
      });
      state.out += ` ${marker} `;
      state.i = parsed.next;
      return;
    }
  }
  if (
    ch === "#" &&
    isCommentBoundary(state.i > 0 ? command[state.i - 1] : undefined)
  ) {
    while (state.i < command.length && command[state.i] !== "\n") state.i++;
    return;
  }
  state.out += ch;
  state.i++;
}

export function preprocessShellCommand(command: string): {
  readonly text: string;
  readonly bodies: ShellInputBodies;
  readonly unterminatedHeredoc: boolean;
} {
  const state: CommentStripState = {
    command,
    out: "",
    i: 0,
    quote: null,
    braceDepth: 0,
    parenDepth: 0,
    pendingHeredocs: [],
    heredocs: new Map(),
    herestrings: new Map(),
    expansions: new Map(),
    unterminatedHeredoc: false,
  };

  while (state.i < command.length) {
    const ch = command[state.i] ?? "";
    if (state.pendingHeredocs.length > 0 && ch === "\n") {
      consumePendingHeredocs(state);
      continue;
    }
    if (state.quote !== null) {
      if (state.quote !== "'" && ch === "\\" && state.i + 1 < command.length) {
        if (command[state.i + 1] === "\n") {
          state.i += 2;
          continue;
        }
        if (command[state.i + 1] === "\r" && command[state.i + 2] === "\n") {
          state.i += 3;
          continue;
        }
        state.out += ch + (command[state.i + 1] ?? "");
        state.i += 2;
        continue;
      }
      state.out += ch;
      if (ch === state.quote) state.quote = null;
      state.i++;
      continue;
    }
    stepNormalCommentStrip(state);
  }

  return {
    text: state.out,
    bodies: {
      heredocs: state.heredocs,
      herestrings: state.herestrings,
      expansions: state.expansions,
    },
    unterminatedHeredoc:
      state.unterminatedHeredoc || state.pendingHeredocs.length > 0,
  };
}

export function extractShellInputMarkers(
  text: string,
  { heredocs, herestrings, expansions }: ShellInputBodies,
): {
  readonly cleanedText: string;
  readonly heredocBodies: readonly string[];
  readonly herestringBodies: readonly string[];
  readonly expansionCommands: readonly string[];
} {
  const heredocBodies: string[] = [];
  const herestringBodies: string[] = [];
  const expansionCommands: string[] = [];
  let cleaned = text;
  if (heredocs.size > 0 && cleaned.includes("__MERGE_SAFETY_HEREDOC_")) {
    cleaned = cleaned.replace(HEREDOC_MARKER_PATTERN, (marker) => {
      const body = heredocs.get(marker);
      if (body !== undefined) heredocBodies.push(body);
      expansionCommands.push(...(expansions.get(marker) ?? []));
      return "";
    });
  }
  if (herestrings.size > 0 && cleaned.includes("__MERGE_SAFETY_HERESTRING_")) {
    cleaned = cleaned.replace(HERESTRING_MARKER_PATTERN, (marker) => {
      const body = herestrings.get(marker);
      if (body !== undefined) herestringBodies.push(body);
      expansionCommands.push(...(expansions.get(marker) ?? []));
      return "";
    });
  }
  return {
    cleanedText: cleaned.trim(),
    heredocBodies,
    herestringBodies,
    expansionCommands,
  };
}
