import { type Token, tokenizeShell } from "../git-safety/shell-tokenizer";
import { extractHeredocMarkers, preprocessShellCommand } from "./merge-shell-input";
import type { ParsedSegment } from "./merge-request";

export type ShellStatement =
  | {
      readonly kind: "command";
      readonly segment: ParsedSegment;
      readonly pipedTo: string | null;
    }
  | {
      readonly kind: "function-def";
      readonly name: string;
      readonly bodySegments: readonly ParsedSegment[];
    }
  | {
      readonly kind: "array-assign";
      readonly name: string;
      readonly rawElementsText: string;
    };

const LEADING_CONTROL_FLOW_KEYWORD =
  /^(?:if|then|elif|else|fi|while|until|do|done|esac|!)(?=\s|$)/;
const ARRAY_ASSIGN_PREFIX_PATTERN =
  /^(?:(?:export|local|readonly|declare|typeset)(?:\s+[-+][A-Za-z]+)*\s+)?([A-Za-z_][A-Za-z0-9_]*)=$/;
const FUNC_PARENS_NAME_PATTERN = /^(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)$/;
const FUNC_KEYWORD_NAME_PATTERN = /^function\s+([A-Za-z_][A-Za-z0-9_-]*)$/;

function stripLeadingControlFlowKeywords(segment: string): string {
  let current = segment.trim();
  while (current.length > 0) {
    const match = current.match(LEADING_CONTROL_FLOW_KEYWORD);
    if (!match) break;
    current = current.slice(match[0].length).trimStart();
  }
  return current;
}

function tokensToParsedSegments(
  tokens: readonly Token[],
  heredocs: ReadonlyMap<string, string>,
): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  let currentText = "";
  let currentHeredocs: string[] = [];
  let pendingPipeSource: string | null = null;

  const flush = (nextPipeSource: string | null): void => {
    const { cleanedText, bodies } = extractHeredocMarkers(
      currentText,
      heredocs,
    );
    const normalized = stripLeadingControlFlowKeywords(cleanedText);
    const allBodies = [...currentHeredocs, ...bodies];
    if (normalized.length > 0) {
      segments.push({
        text: normalized,
        heredocBodies: allBodies,
        pipedFrom: pendingPipeSource,
      });
      pendingPipeSource = nextPipeSource === "|" ? normalized : null;
    } else if (nextPipeSource !== "|") {
      pendingPipeSource = null;
    }
    currentText = "";
    currentHeredocs = [];
  };

  for (const token of tokens) {
    if (token.type === "operator") {
      flush(token.value);
    } else if (token.type === "heredoc-body") {
      if (currentText.trim().length > 0) {
        currentHeredocs.push(token.value);
      } else if (segments.length > 0) {
        const last = segments[segments.length - 1];
        if (last) {
          segments[segments.length - 1] = {
            ...last,
            heredocBodies: [...last.heredocBodies, token.value],
          };
        }
      }
    } else {
      currentText += token.value;
    }
  }
  flush(null);

  return segments;
}

function skipWhitespaceAndNewlineTokens(
  tokens: readonly Token[],
  start: number,
): number {
  let i = start;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) break;
    if (
      (tok.type === "operator" && tok.value === "\n") ||
      (tok.type === "text" && tok.value.trim().length === 0)
    ) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function collectBraceBody(
  tokens: readonly Token[],
  openIndex: number,
): { readonly bodyTokens: readonly Token[]; readonly nextIndex: number } | null {
  const openTok = tokens[openIndex];
  if (!openTok) return null;

  const bodyTokens: Token[] = [];
  let depth = 0;
  let i = openIndex;

  if (openTok.type === "operator" && openTok.value === "{") {
    depth = 1;
    i++;
  } else if (openTok.type === "text" && openTok.value.trimStart().startsWith("{")) {
    depth = 1;
    const trimmed = openTok.value.trimStart().slice(1);
    if (trimmed.endsWith("}")) {
      const inner = trimmed.slice(0, -1);
      if (inner.length > 0) bodyTokens.push({ type: "text", value: inner });
      return { bodyTokens, nextIndex: openIndex + 1 };
    }
    if (trimmed.length > 0) bodyTokens.push({ type: "text", value: trimmed });
    i++;
  } else {
    return null;
  }

  while (i < tokens.length && depth > 0) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.type === "operator" && tok.value === "{") {
      depth++;
      bodyTokens.push(tok);
    } else if (tok.type === "operator" && tok.value === "}") {
      depth--;
      if (depth > 0) bodyTokens.push(tok);
    } else if (depth === 1 && tok.type === "text" && tok.value.trimEnd().endsWith("}")) {
      const beforeBrace = tok.value.trimEnd().slice(0, -1);
      if (beforeBrace.length > 0) bodyTokens.push({ type: "text", value: beforeBrace });
      depth--;
    } else {
      bodyTokens.push(tok);
    }
    i++;
  }

  return depth === 0 ? { bodyTokens, nextIndex: i } : null;
}

function tryConsumeFunctionDef(
  tokens: readonly Token[],
  trimmedText: string,
  operatorIndex: number,
  heredocs: ReadonlyMap<string, string>,
): { readonly statement: ShellStatement; readonly nextIndex: number } | null {
  const op = tokens[operatorIndex];
  if (op?.type !== "operator") return null;

  let funcName: string | null = null;
  let bodyStart = -1;

  if (op.value === "(") {
    const closeParen = tokens[operatorIndex + 1];
    if (closeParen?.type !== "operator" || closeParen.value !== ")") return null;
    const nameMatch = trimmedText.match(FUNC_PARENS_NAME_PATTERN);
    if (!nameMatch?.[1]) return null;
    funcName = nameMatch[1];
    bodyStart = skipWhitespaceAndNewlineTokens(tokens, operatorIndex + 2);
  } else if (op.value === "{") {
    const nameMatch = trimmedText.match(FUNC_KEYWORD_NAME_PATTERN);
    if (!nameMatch?.[1]) return null;
    funcName = nameMatch[1];
    bodyStart = operatorIndex;
  } else {
    return null;
  }

  const collected = collectBraceBody(tokens, bodyStart);
  if (collected === null) return null;

  return {
    statement: {
      kind: "function-def",
      name: funcName,
      bodySegments: tokensToParsedSegments(collected.bodyTokens, heredocs),
    },
    nextIndex: collected.nextIndex,
  };
}

function tryConsumeProcessSubstitution(
  tokens: readonly Token[],
  currentText: string,
  operatorIndex: number,
  heredocs: ReadonlyMap<string, string>,
): { readonly statements: readonly ShellStatement[]; readonly nextIndex: number } | null {
  const op = tokens[operatorIndex];
  if (op?.type !== "operator" || op.value !== "(") return null;
  if (!currentText.trimEnd().endsWith("<")) return null;

  const outerText = currentText.trimEnd().slice(0, -1).trim();
  const innerTokens: Token[] = [];
  let depth = 1;
  let i = operatorIndex + 1;
  while (i < tokens.length && depth > 0) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.type === "operator" && tok.value === "(") {
      depth++;
      innerTokens.push(tok);
    } else if (tok.type === "operator" && tok.value === ")") {
      depth--;
      if (depth > 0) innerTokens.push(tok);
    } else {
      innerTokens.push(tok);
    }
    i++;
  }
  if (depth !== 0) return null;

  const innerSegments = tokensToParsedSegments(innerTokens, heredocs);
  const pipedTo = outerText.length > 0 ? outerText : null;
  return {
    statements: innerSegments.map((segment) => ({
      kind: "command" as const,
      segment,
      pipedTo,
    })),
    nextIndex: i,
  };
}

function tryConsumeArrayAssign(
  tokens: readonly Token[],
  trimmedText: string,
  operatorIndex: number,
): { readonly statement: ShellStatement; readonly nextIndex: number } | null {
  const op = tokens[operatorIndex];
  if (op?.type !== "operator" || op.value !== "(") return null;
  const assignMatch = trimmedText.match(ARRAY_ASSIGN_PREFIX_PATTERN);
  if (!assignMatch?.[1]) return null;

  let depth = 1;
  let i = operatorIndex + 1;
  let rawElementsText = "";

  while (i < tokens.length && depth > 0) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.type === "operator" && tok.value === "(") {
      depth++;
      rawElementsText += "(";
    } else if (tok.type === "operator" && tok.value === ")") {
      depth--;
      if (depth > 0) rawElementsText += ")";
    } else {
      rawElementsText += tok.value;
    }
    i++;
  }

  return depth === 0
    ? {
        statement: {
          kind: "array-assign",
          name: assignMatch[1],
          rawElementsText,
        },
        nextIndex: i,
      }
    : null;
}

function peekNextCommandText(
  tokens: readonly Token[],
  start: number,
): string | null {
  let buf = "";
  for (let i = start; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.type === "operator") {
      if (buf.trim().length > 0) break;
      continue;
    }
    if (tok.type === "text") buf += tok.value;
  }
  const normalized = stripLeadingControlFlowKeywords(buf);
  return normalized.length > 0 ? normalized : null;
}

export function parseShellStatements(command: string): {
  readonly statements: readonly ShellStatement[];
  readonly unbalanced: boolean;
} {
  const preprocessed = preprocessShellCommand(command);
  const { tokens, unbalanced: lexUnbalanced } = tokenizeShell(preprocessed.text);
  const unbalanced = lexUnbalanced || preprocessed.unterminatedHeredoc;
  const statements: ShellStatement[] = [];
  let currentText = "";
  let currentHeredocs: string[] = [];
  let pendingPipeSource: string | null = null;

  const flushCommand = (nextOp: string | null): void => {
    const { cleanedText, bodies } = extractHeredocMarkers(
      currentText,
      preprocessed.heredocs,
    );
    const normalized = stripLeadingControlFlowKeywords(cleanedText);
    const allBodies = [...currentHeredocs, ...bodies];
    if (normalized.length > 0) {
      statements.push({
        kind: "command",
        segment: {
          text: normalized,
          heredocBodies: allBodies,
          pipedFrom: pendingPipeSource,
        },
        pipedTo: null,
      });
      pendingPipeSource = nextOp === "|" ? normalized : null;
    } else if (nextOp !== "|") {
      pendingPipeSource = null;
    }
    currentText = "";
    currentHeredocs = [];
  };

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) break;

    if (token.type === "operator") {
      const procSub = tryConsumeProcessSubstitution(
        tokens,
        currentText,
        i,
        preprocessed.heredocs,
      );
      if (procSub !== null) {
        for (const subStmt of procSub.statements) {
          statements.push(subStmt);
        }
        i = procSub.nextIndex;
        continue;
      }

      const trimmed = stripLeadingControlFlowKeywords(currentText);
      const consumed =
        trimmed.length > 0
          ? (tryConsumeFunctionDef(tokens, trimmed, i, preprocessed.heredocs) ??
            tryConsumeArrayAssign(tokens, trimmed, i))
          : null;
      if (consumed !== null) {
        currentText = "";
        currentHeredocs = [];
        pendingPipeSource = null;
        statements.push(consumed.statement);
        i = consumed.nextIndex;
        continue;
      }

      const prevCount = statements.length;
      flushCommand(token.value);
      if (token.value === "|" && statements.length > prevCount) {
        const lastIndex = statements.length - 1;
        const lastStmt = statements[lastIndex];
        if (lastStmt?.kind === "command") {
          statements[lastIndex] = {
            ...lastStmt,
            pipedTo: peekNextCommandText(tokens, i + 1),
          };
        }
      }
      i++;
      continue;
    }

    if (token.type === "heredoc-body") {
      if (currentText.trim().length > 0) {
        currentHeredocs.push(token.value);
      } else {
        const lastIndex = statements.length - 1;
        const lastStmt = statements[lastIndex];
        if (lastStmt?.kind === "command") {
          statements[lastIndex] = {
            ...lastStmt,
            segment: {
              ...lastStmt.segment,
              heredocBodies: [...lastStmt.segment.heredocBodies, token.value],
            },
          };
        }
      }
      i++;
      continue;
    }

    currentText += token.value;
    i++;
  }

  flushCommand(null);
  return { statements, unbalanced };
}
