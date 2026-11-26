// Accepted decision MAG-228: adapted from runkids/skillshare internal/hooks/codex_trust.go (commit d739a014).
// MIT License
// Copyright (c) 2025 runkids
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.

import { fileURLToPath } from "node:url";
import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import {
  extractConfigObject,
  extractInstalledPluginPath,
  extractPluginSource,
  parseCodexHooksList,
  parseCodexMarketplaceList,
} from "./codex-rpc-parsers.ts";
import type { PathValidator } from "./programs.ts";
import {
  isConfirmedProgramResult,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

export type CodexHookEntry = {
  readonly key: string;
  readonly sourcePath: string;
  readonly enabled: boolean;
  readonly currentHash: string;
  readonly trustStatus: string;
};

export type CodexConfigEdit = {
  readonly keyPath: string;
  readonly value: unknown;
  readonly mergeStrategy: "replace";
};

export type CodexAppServerReadResult =
  | {
      readonly ok: true;
      readonly config: object;
      readonly hooks: readonly CodexHookEntry[];
    }
  | { readonly ok: false; readonly error: string };

export type CodexPluginReadResult =
  | {
      readonly ok: true;
      readonly sourceType: string;
      readonly sourcePath: string;
      readonly installedPath?: string;
    }
  | { readonly ok: false; readonly error: string };

export type CodexMarketplaceEntry = {
  readonly name: string;
  readonly path: string;
};

export type CodexMarketplaceListResult =
  | {
      readonly ok: true;
      readonly marketplaces: readonly CodexMarketplaceEntry[];
    }
  | { readonly ok: false; readonly error: string };

export type CodexBatchWriteResult =
  | { readonly ok: true; readonly confirmed: true }
  | { readonly ok: false; readonly confirmed: boolean; readonly error: string };

type JsonRpcResponse = {
  readonly id: number;
  readonly result: unknown;
  readonly errorMessage: string | null;
};

const codexRpcTimeoutMilliseconds = 60_000;
const bareKeySegmentPattern = /^[A-Za-z0-9_-]+$/;
const codexSessionScriptPath = fileURLToPath(
  new URL("../../scripts/codex-app-server-session.ts", import.meta.url),
);

function escapeCodexKeySegment(segment: string): string {
  return segment.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function toCodexKeyPath(tokens: readonly string[]): string {
  return tokens
    .map((segment) =>
      bareKeySegmentPattern.test(segment)
        ? segment
        : `"${escapeCodexKeySegment(segment)}"`,
    )
    .join(".");
}

export function toCodexHookTrustKeyPath(hookKey: string): string {
  return `hooks.state."${escapeCodexKeySegment(hookKey)}".trusted_hash`;
}

function encodeRpcLines(messages: readonly object[]): Uint8Array {
  const payload = `${messages.map((msg) => JSON.stringify(msg)).join("\n")}\n`;
  return new TextEncoder().encode(payload);
}

function parseResponseLine(line: string): JsonRpcResponse | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const method: unknown = Object.hasOwn(parsed, "method")
    ? Reflect.get(parsed, "method")
    : undefined;
  if (typeof method === "string" && method.length > 0) return null;
  const id: unknown = Object.hasOwn(parsed, "id")
    ? Reflect.get(parsed, "id")
    : undefined;
  if (typeof id !== "number") return null;
  const errObj: unknown = Object.hasOwn(parsed, "error")
    ? Reflect.get(parsed, "error")
    : undefined;
  let errorMessage: string | null = null;
  if (typeof errObj === "object" && errObj !== null && !Array.isArray(errObj)) {
    const msg: unknown = Reflect.get(errObj, "message");
    errorMessage = typeof msg === "string" ? msg : "unknown JSON-RPC error";
  }
  const result: unknown = Object.hasOwn(parsed, "result")
    ? Reflect.get(parsed, "result")
    : undefined;
  return { id, result, errorMessage };
}

function parseRpcResponses(stdout: string): Map<number, JsonRpcResponse> {
  const responses = new Map<number, JsonRpcResponse>();
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const response = parseResponseLine(trimmed);
    if (response !== null) {
      responses.set(response.id, response);
    }
  }
  return responses;
}

function requireResponse(
  responses: Map<number, JsonRpcResponse>,
  id: number,
  method: string,
):
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string } {
  const response = responses.get(id);
  if (response === undefined) {
    return {
      ok: false,
      error: `codex app-server returned no response for ${method}.`,
    };
  }
  if (response.errorMessage !== null) {
    return {
      ok: false,
      error: `codex app-server ${method}: ${response.errorMessage}`,
    };
  }
  return { ok: true, result: response.result };
}

function parseInitializedResponses(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  label: string,
):
  | { readonly ok: true; readonly responses: Map<number, JsonRpcResponse> }
  | { readonly ok: false; readonly error: string } {
  if (exitCode !== 0) {
    return {
      ok: false,
      error: `codex app-server ${label} exited ${String(exitCode)}: ${stderr.trim()}`,
    };
  }
  const responses = parseRpcResponses(stdout);
  const initResp = requireResponse(responses, 1, "initialize");
  if (!initResp.ok) return initResp;
  return { ok: true, responses };
}

async function runInspectCodexRpc(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly validatePath: PathValidator;
  readonly requests: readonly object[];
  readonly label: string;
}): Promise<
  | { readonly ok: true; readonly responses: Map<number, JsonRpcResponse> }
  | { readonly ok: false; readonly error: string }
> {
  const input = encodeRpcLines(params.requests);
  try {
    const ran = await runInspectProgram(
      params.programs,
      params.validatePath(process.execPath),
      [
        codexSessionScriptPath,
        params.validatePath(params.codexPath),
        "app-server",
      ],
      { CODEX_HOME: params.codexHome },
      params.validatePath,
      input,
    );
    return parseInitializedResponses(
      ran.exitCode,
      ran.stdout,
      ran.stderr,
      params.label,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `codex app-server ${params.label} failed to run: ${message}`,
    };
  }
}

export async function readCodexAppServerState(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly validatePath: PathValidator;
}): Promise<CodexAppServerReadResult> {
  const rpc = await runInspectCodexRpc({
    ...params,
    label: "read",
    requests: [
      { jsonrpc: "2.0", id: 2, method: "config/read", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "hooks/list",
        params: { cwds: [params.codexHome] },
      },
    ],
  });
  if (!rpc.ok) return rpc;
  const configResp = requireResponse(rpc.responses, 2, "config/read");
  if (!configResp.ok) return configResp;
  const hooksResp = requireResponse(rpc.responses, 3, "hooks/list");
  if (!hooksResp.ok) return hooksResp;
  const config = extractConfigObject(configResp.result);
  if (config === null) {
    return {
      ok: false,
      error: "codex app-server config/read returned invalid config.",
    };
  }
  const parsedHooks = parseCodexHooksList(hooksResp.result);
  return parsedHooks.ok
    ? { ok: true, config, hooks: parsedHooks.hooks }
    : parsedHooks;
}

export async function listCodexMarketplaces(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly validatePath: PathValidator;
}): Promise<CodexMarketplaceListResult> {
  const rpc = await runInspectCodexRpc({
    ...params,
    label: "plugin/list",
    requests: [{ jsonrpc: "2.0", id: 2, method: "plugin/list", params: {} }],
  });
  if (!rpc.ok) return rpc;
  const listResp = requireResponse(rpc.responses, 2, "plugin/list");
  if (!listResp.ok) return listResp;
  return parseCodexMarketplaceList(listResp.result);
}

export async function readCodexPlugin(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly pluginName: string;
  readonly marketplacePath: string;
  readonly validatePath: PathValidator;
}): Promise<CodexPluginReadResult> {
  const rpc = await runInspectCodexRpc({
    programs: params.programs,
    codexPath: params.codexPath,
    codexHome: params.codexHome,
    validatePath: params.validatePath,
    label: "plugin/read",
    requests: [
      {
        jsonrpc: "2.0",
        id: 2,
        method: "plugin/read",
        params: {
          pluginName: params.pluginName,
          marketplacePath: params.marketplacePath,
        },
      },
    ],
  });
  if (!rpc.ok) return rpc;
  const readResp = requireResponse(rpc.responses, 2, "plugin/read");
  if (!readResp.ok) return readResp;

  const source = extractPluginSource(readResp.result);
  if (source === null) {
    return { ok: false, error: "plugin/read response missing source object." };
  }
  const sourceType: unknown = Reflect.get(source, "type");
  const sourcePath: unknown = Reflect.get(source, "path");
  if (
    typeof sourceType !== "string" ||
    typeof sourcePath !== "string" ||
    sourcePath.length === 0
  ) {
    return {
      ok: false,
      error: "plugin/read response missing source.type or source.path.",
    };
  }
  const installedPath = extractInstalledPluginPath(readResp.result);
  return installedPath === undefined
    ? { ok: true, sourceType, sourcePath }
    : { ok: true, sourceType, sourcePath, installedPath };
}

export async function writeCodexAppServerConfig<Effect extends string>(params: {
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly edits: readonly CodexConfigEdit[];
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
}): Promise<CodexBatchWriteResult> {
  const input = encodeRpcLines([
    {
      jsonrpc: "2.0",
      id: 2,
      method: "config/batchWrite",
      params: { edits: params.edits },
    },
  ]);
  const ran = await runDomainProgram(
    params.programs,
    params.recorded,
    params.validatePath(process.execPath),
    [
      codexSessionScriptPath,
      params.validatePath(params.codexPath),
      "app-server",
    ],
    { CODEX_HOME: params.codexHome },
    params.validatePath,
    codexRpcTimeoutMilliseconds,
    input,
  );
  const confirmed = isConfirmedProgramResult(ran, params.signal.aborted);
  if (!confirmed) {
    return {
      ok: false,
      confirmed: false,
      error: "codex app-server config/batchWrite was not confirmed.",
    };
  }
  const rpc = parseInitializedResponses(
    ran.exitCode,
    ran.stdout,
    ran.stderr,
    "config/batchWrite",
  );
  if (!rpc.ok) return { ok: false, confirmed: true, error: rpc.error };
  const writeResp = requireResponse(rpc.responses, 2, "config/batchWrite");
  if (!writeResp.ok) {
    return { ok: false, confirmed: true, error: writeResp.error };
  }
  return { ok: true, confirmed: true };
}
