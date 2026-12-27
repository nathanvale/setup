import { readFileSync } from "node:fs";
import { isPlainRecord, type MergeCheckVerdict } from "./merge-policy";

export interface SessionCandidate {
  readonly text: string;
  readonly lastAssistantText: string | null;
}

export type TranscriptLoadResult =
  | { readonly status: "ok"; readonly candidates: readonly SessionCandidate[] }
  | { readonly status: "missing" }
  | { readonly status: "unreadable" }
  | { readonly status: "malformed-line"; readonly lineNumber: number };

const PASTED_CONTENT_PATTERN =
  /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content>/gi;

const SYSTEM_REMINDER_PATTERN =
  /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi;

const BASH_BLOCK_PATTERN =
  /<(bash-input|bash-stdout|bash-stderr)\b[^>]*>[\s\S]*?<\/\1>/gi;

interface PullRequestReference {
  readonly number: number;
  readonly repository: string | null;
}

const QUALIFIED_REFERENCE_PATTERN =
  /(?:^|[\s([{"'`,;:])([A-Za-z0-9._/-]+)?#(\d+)(?![0-9A-Za-z])/g;

const PULL_REQUEST_WORD_PATTERN = /^(?:pr|prs|pull|pulls)$/i;

const PR_NUMBER_PATTERNS: readonly RegExp[] = [
  /\bpr\s+#?(\d+)(?![0-9A-Za-z])/gi,
  /\bpull\s+request\s+#?(\d+)(?![0-9A-Za-z])/gi,
  /\/pull\/(\d+)(?![0-9])/gi,
];

export function normalizeMatchText(text: string): string {
  return text
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function stripInjectedBlocks(text: string): string {
  return text
    .replace(PASTED_CONTENT_PATTERN, " ")
    .replace(SYSTEM_REMINDER_PATTERN, " ")
    .replace(BASH_BLOCK_PATTERN, " ");
}

export function extractQuotedSegments(why: string): readonly string[] {
  const straightened = why.replace(/[\u201c\u201d]/g, '"');
  const segments: string[] = [];
  const pattern = /"([^"]*)"/g;
  let match = pattern.exec(straightened);
  while (match !== null) {
    const raw = match[1] ?? "";
    const normalized = normalizeMatchText(raw);
    if (normalized.length >= 2) {
      segments.push(normalized);
    }
    match = pattern.exec(straightened);
  }
  return segments;
}

function collectReferences(
  template: RegExp,
  text: string,
  read: (match: RegExpExecArray) => PullRequestReference | null,
): PullRequestReference[] {
  const references: PullRequestReference[] = [];
  const pattern = new RegExp(template.source, template.flags);
  let match = pattern.exec(text);
  while (match !== null) {
    const reference = read(match);
    if (reference !== null) references.push(reference);
    match = pattern.exec(text);
  }
  return references;
}

function readPullRequestNumber(raw: string | undefined): number | null {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function extractPullRequestReferences(
  text: string,
): readonly PullRequestReference[] {
  const qualified = collectReferences(QUALIFIED_REFERENCE_PATTERN, text, (match) => {
    const number = readPullRequestNumber(match[2]);
    if (number === null) return null;
    const qualifier = match[1] ?? null;
    const repository =
      qualifier === null || PULL_REQUEST_WORD_PATTERN.test(qualifier)
        ? null
        : qualifier;
    return { number, repository };
  });
  const unqualified = PR_NUMBER_PATTERNS.flatMap((template) =>
    collectReferences(template, text, (match) => {
      const number = readPullRequestNumber(match[1]);
      return number === null ? null : { number, repository: null };
    }),
  );
  return [...qualified, ...unqualified];
}

function lastPathPart(name: string): string {
  return name.split("/").filter((part) => part.length > 0).pop() ?? name;
}

function referenceNamesRequest(
  reference: PullRequestReference,
  repository: string,
  pullRequestNumber: number,
): boolean {
  if (reference.number !== pullRequestNumber) return false;
  if (reference.repository === null) return true;
  const named = reference.repository.toLowerCase();
  const requested = repository.toLowerCase();
  if (named === requested) return true;
  if (named.includes("/") && requested.includes("/")) return false;
  return lastPathPart(named) === lastPathPart(requested);
}

function extractMessageText(message: unknown): string | null {
  if (!isPlainRecord(message)) return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;

  const parts: string[] = [];
  for (const item of content) {
    if (
      isPlainRecord(item) &&
      item.type === "text" &&
      typeof item.text === "string"
    ) {
      parts.push(item.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

function isHumanOrigin(entry: Record<string, unknown>): boolean {
  return isPlainRecord(entry.origin) && entry.origin.kind === "human";
}

function isNonSidechain(entry: Record<string, unknown>): boolean {
  return entry.isSidechain === false || entry.isSidechain === undefined;
}

export function loadSessionCandidates(
  transcriptPath: string | undefined,
): TranscriptLoadResult {
  if (!transcriptPath || transcriptPath.trim().length === 0) {
    return { status: "missing" };
  }

  let rawText: string;
  try {
    rawText = readFileSync(transcriptPath, "utf8");
  } catch {
    return { status: "unreadable" };
  }

  const candidates: SessionCandidate[] = [];
  let lastAssistantText: string | null = null;

  const lines = rawText.split("\n");
  let lastLineIndex = lines.length - 1;
  while (lastLineIndex >= 0 && (lines[lastLineIndex] ?? "").trim().length === 0) {
    lastLineIndex--;
  }

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (index === lastLineIndex) continue;
      return { status: "malformed-line", lineNumber: index + 1 };
    }
    if (!isPlainRecord(parsed)) {
      if (index === lastLineIndex) continue;
      return { status: "malformed-line", lineNumber: index + 1 };
    }

    if (parsed.type === "assistant" && isNonSidechain(parsed)) {
      const assistantText = extractMessageText(parsed.message);
      if (assistantText !== null && assistantText.trim().length > 0) {
        lastAssistantText = assistantText;
      }
      continue;
    }

    if (parsed.type !== "user") continue;
    if (!isHumanOrigin(parsed)) continue;
    if (!isNonSidechain(parsed)) continue;

    const rawMessageText = extractMessageText(parsed.message);
    if (rawMessageText === null) continue;

    const stripped = stripInjectedBlocks(rawMessageText);
    candidates.push({ text: stripped, lastAssistantText });
  }

  return { status: "ok", candidates };
}

function candidateMatchesPullRequest(
  candidate: SessionCandidate,
  repository: string,
  pullRequestNumber: number,
): boolean {
  const names = (reference: PullRequestReference): boolean =>
    referenceNamesRequest(reference, repository, pullRequestNumber);
  const messageReferences = extractPullRequestReferences(candidate.text);
  if (messageReferences.length > 0) {
    return messageReferences.some(names);
  }
  if (candidate.lastAssistantText === null) {
    return false;
  }
  return extractPullRequestReferences(candidate.lastAssistantText).some(names);
}

export function checkSessionTypedYes(params: {
  readonly repository: string;
  readonly pullRequestNumber: number;
  readonly why: string;
  readonly transcriptPath: string | undefined;
}): MergeCheckVerdict {
  const repair = `ask Nathan in this session, then run \`tools/merge-pr.sh ${params.repository} ${params.pullRequestNumber} 'Nathan 19:26: "Yes, merge ${params.pullRequestNumber}"'\` with his exact words.`;

  const quotedSegments = extractQuotedSegments(params.why);
  if (quotedSegments.length === 0) {
    return {
      decision: "refuse",
      cause: `refused: merge of ${params.repository}#${params.pullRequestNumber} has no quoted words of 2 or more characters in WHY.`,
      repair,
    };
  }

  const loaded = loadSessionCandidates(params.transcriptPath);
  if (loaded.status === "missing") {
    return {
      decision: "refuse",
      cause: `refused: merge of ${params.repository}#${params.pullRequestNumber} has no session transcript path to verify Nathan's yes.`,
      repair,
    };
  }
  if (loaded.status === "unreadable") {
    return {
      decision: "refuse",
      cause: `refused: merge of ${params.repository}#${params.pullRequestNumber} cannot read the session transcript to verify Nathan's yes.`,
      repair,
    };
  }

  if (loaded.status === "malformed-line") {
    return {
      decision: "refuse",
      cause: `refused: merge of ${params.repository}#${params.pullRequestNumber} cannot trust the session transcript: line ${loaded.lineNumber} is not a valid JSON entry and is not the last line still being written.`,
      repair: `${repair.replace(/\.$/, "")}, once the transcript at line ${loaded.lineNumber} is readable again; if it stays broken, start a new session and ask there.`,
    };
  }

  let matchedWordsWithoutPr = false;
  for (const candidate of loaded.candidates) {
    const normalizedMessage = normalizeMatchText(candidate.text);
    const wordsMatch = quotedSegments.every((segment) =>
      normalizedMessage.includes(segment),
    );
    if (!wordsMatch) continue;
    if (
      candidateMatchesPullRequest(
        candidate,
        params.repository,
        params.pullRequestNumber,
      )
    ) {
      return { decision: "allow" };
    }
    matchedWordsWithoutPr = true;
  }

  if (matchedWordsWithoutPr) {
    return {
      decision: "refuse",
      cause: `refused: merge of ${params.repository}#${params.pullRequestNumber} has quoted words in this session, but they do not name pull request #${params.pullRequestNumber}.`,
      repair,
    };
  }

  return {
    decision: "refuse",
    cause: `refused: merge of ${params.repository}#${params.pullRequestNumber} has no matching yes. The quoted words were not found in a message Nathan typed in this session.`,
    repair,
  };
}
