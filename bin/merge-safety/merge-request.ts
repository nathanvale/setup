import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  getCommandWords,
  normalizeExecutableName,
} from "../git-safety/shell-tokenizer";
import {
  GITHUB_API_GRAPHQL_URL_PATTERN,
  GITHUB_API_REST_MERGE_URL_PATTERN,
  INLINE_QUERY_REPAIR,
  MERGE_MUTATION_PATTERN,
  MERGE_PR_REPAIR,
  type MergeCheckVerdict,
  REST_MERGE_PATH_PATTERN,
} from "./merge-policy";

export interface ParsedSegment {
  readonly text: string;
  readonly heredocBodies: readonly string[];
  readonly pipedFrom: string | null;
}

export const HTTP_CLIENT_EXECUTABLES = new Set([
  "curl",
  "wget",
  "http",
  "https",
]);

const GH_API_OPTIONS_WITH_VALUE = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "--raw-field",
  "-F",
  "--field",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--input",
  "--hostname",
  "--cache",
  "-p",
  "--preview",
]);

const CURL_DATA_FLAGS = new Set([
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--data-ascii",
  "--json",
]);

const WGET_DATA_FLAGS = new Set(["--post-data", "--body-data"]);
const WGET_FILE_FLAGS = new Set(["--post-file", "--body-file"]);

function readLocalFileText(
  rawPath: string,
  cwd: string | null,
): string | null {
  const filePath = isAbsolute(rawPath)
    ? rawPath
    : cwd !== null
      ? resolve(cwd, rawPath)
      : null;
  if (filePath === null) return null;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function normalizeApiEndpoint(rawEndpoint: string): string {
  const withoutOrigin = rawEndpoint.replace(/^https?:\/\/[^/]+\//i, "");
  const queryIndex = withoutOrigin.indexOf("?");
  const pathOnly =
    queryIndex >= 0 ? withoutOrigin.slice(0, queryIndex) : withoutOrigin;
  return pathOnly.replace(/^\/+/, "");
}

function checkGraphqlQueryText(
  text: string,
  sourceLabel: string,
): MergeCheckVerdict {
  if (MERGE_MUTATION_PATTERN.test(text)) {
    return {
      decision: "refuse",
      cause: `refused: GraphQL merge mutation in ${sourceLabel} is not allowed.`,
      repair: MERGE_PR_REPAIR,
    };
  }
  return { decision: "allow" };
}

function checkStdinGraphqlSource(
  segment: ParsedSegment,
  sourceLabel: string,
): MergeCheckVerdict {
  if (segment.heredocBodies.length > 0) {
    for (const body of segment.heredocBodies) {
      const verdict = checkGraphqlQueryText(body, `${sourceLabel} heredoc`);
      if (verdict.decision === "refuse") return verdict;
    }
    return { decision: "allow" };
  }
  if (segment.pipedFrom !== null) {
    const pipeVerdict = checkGraphqlQueryText(
      segment.pipedFrom,
      `${sourceLabel} stdin`,
    );
    if (pipeVerdict.decision === "refuse") return pipeVerdict;
    const { head } = getCommandWords(segment.pipedFrom);
    const pipeExe = normalizeExecutableName(head);
    if (pipeExe === "echo" || pipeExe === "printf") {
      return { decision: "allow" };
    }
  }
  return {
    decision: "refuse",
    cause: `refused: ${sourceLabel} reads a GraphQL query from stdin that cannot be inspected.`,
    repair: INLINE_QUERY_REPAIR,
  };
}

function checkGraphqlFieldArg(
  rawPair: string,
  allowFileRead: boolean,
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  const eqIndex = rawPair.indexOf("=");
  if (eqIndex < 0) return { decision: "allow" };
  const fieldName = rawPair.slice(0, eqIndex).trim();
  if (fieldName !== "query") return { decision: "allow" };
  const value = rawPair.slice(eqIndex + 1);
  if (allowFileRead && value.startsWith("@")) {
    const fileSpec = value.slice(1);
    if (fileSpec === "-") {
      return checkStdinGraphqlSource(segment, "gh api graphql");
    }
    const content = readLocalFileText(fileSpec, cwd);
    if (content === null) {
      return {
        decision: "refuse",
        cause: `refused: gh api graphql query file ${fileSpec} cannot be read.`,
        repair: INLINE_QUERY_REPAIR,
      };
    }
    return checkGraphqlQueryText(content, "gh api graphql");
  }
  return checkGraphqlQueryText(value, "gh api graphql");
}

function checkGhApiGraphql(
  apiArgs: readonly string[],
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  for (let i = 0; i < apiArgs.length; i++) {
    const arg = apiArgs[i] ?? "";
    if (arg === "--") break;

    if (arg === "-f" || arg === "--raw-field") {
      const pair = apiArgs[i + 1] ?? "";
      i++;
      const verdict = checkGraphqlFieldArg(pair, false, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--raw-field=")) {
      const verdict = checkGraphqlFieldArg(
        arg.slice("--raw-field=".length),
        false,
        cwd,
        segment,
      );
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("-f") && arg.length > 2) {
      const verdict = checkGraphqlFieldArg(arg.slice(2), false, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }

    if (arg === "-F" || arg === "--field") {
      const pair = apiArgs[i + 1] ?? "";
      i++;
      const verdict = checkGraphqlFieldArg(pair, true, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--field=")) {
      const verdict = checkGraphqlFieldArg(
        arg.slice("--field=".length),
        true,
        cwd,
        segment,
      );
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("-F") && arg.length > 2) {
      const verdict = checkGraphqlFieldArg(arg.slice(2), true, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }

    if (arg === "--input" || arg.startsWith("--input=")) {
      const inputSpec =
        arg === "--input"
          ? (apiArgs[++i] ?? "")
          : arg.slice("--input=".length);
      if (inputSpec === "-") {
        const stdinVerdict = checkStdinGraphqlSource(segment, "gh api graphql");
        if (stdinVerdict.decision === "refuse") return stdinVerdict;
        continue;
      }
      const content = readLocalFileText(inputSpec, cwd);
      if (content === null) {
        return {
          decision: "refuse",
          cause: `refused: gh api graphql input file ${inputSpec} cannot be read.`,
          repair: INLINE_QUERY_REPAIR,
        };
      }
      const fileVerdict = checkGraphqlQueryText(content, "gh api graphql");
      if (fileVerdict.decision === "refuse") return fileVerdict;
    }
  }

  for (const body of segment.heredocBodies) {
    const verdict = checkGraphqlQueryText(body, "gh api graphql heredoc");
    if (verdict.decision === "refuse") return verdict;
  }

  return { decision: "allow" };
}

export function checkGhApiArgs(
  apiArgs: readonly string[],
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  let endpoint: string | null = null;
  let afterDoubleDash = false;

  for (let i = 0; i < apiArgs.length; i++) {
    const arg = apiArgs[i] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (!arg.includes("=") && GH_API_OPTIONS_WITH_VALUE.has(arg)) {
        i++;
      }
      continue;
    }
    endpoint = arg;
    break;
  }

  if (endpoint === null) return { decision: "allow" };
  const normalized = normalizeApiEndpoint(endpoint);

  if (REST_MERGE_PATH_PATTERN.test(normalized)) {
    return {
      decision: "refuse",
      cause: `refused: gh api merge endpoint ${normalized} is not allowed.`,
      repair: MERGE_PR_REPAIR,
    };
  }

  if (normalized.toLowerCase() === "graphql") {
    return checkGhApiGraphql(apiArgs, cwd, segment);
  }

  return { decision: "allow" };
}

function checkHttpBodyValue(
  value: string,
  allowAtFile: boolean,
  cwd: string | null,
  segment: ParsedSegment,
  exe: string,
): MergeCheckVerdict {
  if (allowAtFile && value.startsWith("@")) {
    const fileSpec = value.slice(1);
    if (fileSpec === "-") {
      return checkStdinGraphqlSource(segment, `${exe} graphql`);
    }
    const content = readLocalFileText(fileSpec, cwd);
    if (content === null) {
      return {
        decision: "refuse",
        cause: `refused: ${exe} graphql body file ${fileSpec} cannot be read.`,
        repair: INLINE_QUERY_REPAIR,
      };
    }
    return checkGraphqlQueryText(content, `${exe} graphql`);
  }
  return checkGraphqlQueryText(value, `${exe} graphql`);
}

export function checkHttpClientCommand(
  exe: string,
  args: readonly string[],
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  const hasRestMergeUrl = args.some((arg) =>
    GITHUB_API_REST_MERGE_URL_PATTERN.test(arg),
  );
  if (hasRestMergeUrl) {
    return {
      decision: "refuse",
      cause: `refused: ${exe} request to GitHub pull request merge endpoint is not allowed.`,
      repair: MERGE_PR_REPAIR,
    };
  }

  const hasGraphqlUrl = args.some((arg) =>
    GITHUB_API_GRAPHQL_URL_PATTERN.test(arg),
  );
  if (!hasGraphqlUrl) return { decision: "allow" };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (CURL_DATA_FLAGS.has(arg)) {
      const value = args[++i] ?? "";
      const verdict = checkHttpBodyValue(value, true, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (
      arg.startsWith("--data=") ||
      arg.startsWith("--data-raw=") ||
      arg.startsWith("--data-binary=") ||
      arg.startsWith("--json=")
    ) {
      const value = arg.slice(arg.indexOf("=") + 1);
      const verdict = checkHttpBodyValue(value, true, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (WGET_DATA_FLAGS.has(arg)) {
      const value = args[++i] ?? "";
      const verdict = checkHttpBodyValue(value, false, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--post-data=") || arg.startsWith("--body-data=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      const verdict = checkHttpBodyValue(value, false, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (WGET_FILE_FLAGS.has(arg)) {
      const fileSpec = args[++i] ?? "";
      const content = readLocalFileText(fileSpec, cwd);
      if (content === null) {
        return {
          decision: "refuse",
          cause: `refused: ${exe} graphql body file ${fileSpec} cannot be read.`,
          repair: INLINE_QUERY_REPAIR,
        };
      }
      const verdict = checkGraphqlQueryText(content, `${exe} graphql`);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--post-file=") || arg.startsWith("--body-file=")) {
      const fileSpec = arg.slice(arg.indexOf("=") + 1);
      const content = readLocalFileText(fileSpec, cwd);
      if (content === null) {
        return {
          decision: "refuse",
          cause: `refused: ${exe} graphql body file ${fileSpec} cannot be read.`,
          repair: INLINE_QUERY_REPAIR,
        };
      }
      const verdict = checkGraphqlQueryText(content, `${exe} graphql`);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    const inlineVerdict = checkGraphqlQueryText(arg, `${exe} graphql`);
    if (inlineVerdict.decision === "refuse") return inlineVerdict;
  }

  for (const body of segment.heredocBodies) {
    const verdict = checkGraphqlQueryText(body, `${exe} graphql heredoc`);
    if (verdict.decision === "refuse") return verdict;
  }
  if (segment.pipedFrom !== null) {
    const verdict = checkGraphqlQueryText(
      segment.pipedFrom,
      `${exe} graphql stdin`,
    );
    if (verdict.decision === "refuse") return verdict;
  }

  return { decision: "allow" };
}
