const defaultRequestTimeoutMs = 30_000;
const defaultOverallTimeoutMs = 55_000;
const gracefulExitWaitMs = 500;
const killExitWaitMs = 500;
const maxStderrBytes = 8_192;

type SessionConfig = {
  readonly requestTimeoutMs: number;
  readonly overallTimeoutMs: number;
  readonly codexPath: string;
  readonly codexArgs: readonly string[];
};

type SessionRequest = {
  readonly raw: string;
  readonly method: string;
  readonly id: number | undefined;
};

type PendingResponse = {
  readonly id: number;
  readonly method: string;
  readonly resolve: (line: string) => void;
  readonly reject: (error: Error) => void;
};

function parsePositiveInt(value: string | undefined, flag: string): number {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error(`${flag} requires a positive integer millisecond value.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive integer millisecond value.`);
  }
  return parsed;
}

function parseSessionArgs(argv: readonly string[]): SessionConfig {
  let requestTimeoutMs = defaultRequestTimeoutMs;
  let overallTimeoutMs = defaultOverallTimeoutMs;
  let index = 0;

  while (index < argv.length) {
    const arg = argv[index];
    if (arg === "--request-timeout-ms") {
      requestTimeoutMs = parsePositiveInt(argv[index + 1], arg);
      index += 2;
      continue;
    }
    if (arg === "--overall-timeout-ms") {
      overallTimeoutMs = parsePositiveInt(argv[index + 1], arg);
      index += 2;
      continue;
    }
    if (arg === "--") {
      index += 1;
      break;
    }
    break;
  }

  const codexPath = argv[index];
  if (codexPath === undefined || codexPath.length === 0) {
    throw new Error(
      "codex-app-server-session requires a codex executable path.",
    );
  }
  return {
    requestTimeoutMs,
    overallTimeoutMs,
    codexPath,
    codexArgs: argv.slice(index + 1),
  };
}

function ownField(record: object, key: string): unknown {
  return Object.hasOwn(record, key) ? Reflect.get(record, key) : undefined;
}

function parseJsonObject(text: string): object | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

function parseSessionRequests(rawInput: string): readonly SessionRequest[] {
  const requests: SessionRequest[] = [];
  for (const rawLine of rawInput.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const parsed = parseJsonObject(trimmed);
    if (parsed === null) {
      throw new Error("Each stdin line must be a JSON-RPC request object.");
    }
    const method = ownField(parsed, "method");
    const id = ownField(parsed, "id");
    requests.push({
      raw: trimmed,
      method:
        typeof method === "string" && method.length > 0 ? method : "unknown",
      id: typeof id === "number" ? id : undefined,
    });
  }
  return requests;
}

function parseResponseId(line: string): number | null {
  const message = parseJsonObject(line);
  if (message === null) return null;
  const method = ownField(message, "method");
  if (typeof method === "string" && method.length > 0) return null;
  const id = ownField(message, "id");
  return typeof id === "number" ? id : null;
}

async function waitForExitOrTimeout(
  exited: Promise<number>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function ignoreError(): void {
  return;
}

async function stopChildProcess(
  child: Bun.Subprocess<"pipe", "pipe", "pipe">,
  graceful: boolean,
): Promise<void> {
  try {
    await child.stdin.end();
  } catch {
    ignoreError();
  }
  if (
    graceful &&
    (await waitForExitOrTimeout(child.exited, gracefulExitWaitMs))
  ) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    ignoreError();
  }
  if (await waitForExitOrTimeout(child.exited, killExitWaitMs)) {
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    ignoreError();
  }
  await child.exited;
}

async function drainStderr(
  stream: ReadableStream<Uint8Array>,
  chunks: string[],
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let capturedBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (capturedBytes < maxStderrBytes) {
        const slice = next.value.subarray(0, maxStderrBytes - capturedBytes);
        capturedBytes += slice.byteLength;
        chunks.push(decoder.decode(slice, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail.length > 0) chunks.push(tail);
  } catch {
    ignoreError();
  } finally {
    reader.releaseLock();
  }
}

async function runSession(
  config: SessionConfig,
  requests: readonly SessionRequest[],
): Promise<void> {
  const child = Bun.spawn([config.codexPath, ...config.codexArgs], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const stderrChunks: string[] = [];
  const stderrReader = drainStderr(child.stderr, stderrChunks);
  const stdoutReader = child.stdout.getReader();
  const overallDeadline = performance.now() + config.overallTimeoutMs;

  const pendingState: { current: PendingResponse | null } = { current: null };
  let childExited = false;
  let exitCodeObserved: number | null = null;

  const formatStderrDetail = (): string => {
    const text = stderrChunks.join("").trim();
    return text.length > 0 ? `: ${text}` : "";
  };

  const exitWatcher = child.exited.then((code) => {
    childExited = true;
    exitCodeObserved = code;
    const active = pendingState.current;
    if (active !== null) {
      pendingState.current = null;
      active.reject(
        new Error(
          `codex app-server exited early (code ${String(code)}) while waiting for ${active.method}${formatStderrDetail()}`,
        ),
      );
    }
  });

  const stdoutPump = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const next = await stdoutReader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          const active = pendingState.current;
          if (line.length > 0 && active !== null) {
            const responseId = parseResponseId(line);
            if (responseId === active.id) {
              pendingState.current = null;
              active.resolve(line);
            }
          }
          newlineIndex = buffer.indexOf("\n");
        }
      }
    } catch {
      ignoreError();
    } finally {
      stdoutReader.releaseLock();
    }
  })();

  const writeLine = async (line: string): Promise<void> => {
    await child.stdin.write(`${line}\n`);
    await child.stdin.flush();
  };

  const sendAndWait = async (
    rawLine: string,
    method: string,
    id: number,
  ): Promise<string> => {
    if (childExited) {
      throw new Error(
        `codex app-server exited early (code ${String(exitCodeObserved)}) before ${method}${formatStderrDetail()}`,
      );
    }
    const remainingOverallMs = Math.floor(overallDeadline - performance.now());
    if (remainingOverallMs <= 0) {
      throw new Error(`codex app-server session timed out before ${method}`);
    }
    const waitMs = Math.min(config.requestTimeoutMs, remainingOverallMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const responsePromise = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => {
        if (pendingState.current?.id === id) {
          pendingState.current = null;
          reject(
            new Error(
              `codex app-server timed out waiting for ${method} after ${String(waitMs)}ms`,
            ),
          );
        }
      }, waitMs);
      pendingState.current = {
        id,
        method,
        resolve: (line) => {
          if (timer !== undefined) clearTimeout(timer);
          resolve(line);
        },
        reject: (error) => {
          if (timer !== undefined) clearTimeout(timer);
          reject(error);
        },
      };
    });
    try {
      await writeLine(rawLine);
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer);
      if (pendingState.current?.id === id) {
        pendingState.current = null;
      }
      void responsePromise.catch(ignoreError);
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `codex app-server exited early while sending ${method}: ${detail}${formatStderrDetail()}`,
        { cause: error },
      );
    }
    return responsePromise;
  };

  let succeeded = false;
  try {
    const initLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "setup", version: "0" } },
    });
    const initResponse = await sendAndWait(initLine, "initialize", 1);
    process.stdout.write(`${initResponse}\n`);

    await writeLine(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));

    for (const request of requests) {
      if (request.id === undefined) {
        await writeLine(request.raw);
        continue;
      }
      const responseLine = await sendAndWait(
        request.raw,
        request.method,
        request.id,
      );
      process.stdout.write(`${responseLine}\n`);
    }
    succeeded = true;
  } finally {
    await stopChildProcess(child, succeeded);
    await stdoutReader.cancel().catch(() => undefined);
    await Promise.allSettled([exitWatcher, stdoutPump, stderrReader]);
  }
}

async function main(): Promise<void> {
  const config = parseSessionArgs(process.argv.slice(2));
  const rawInput = await new Response(Bun.stdin.stream()).text();
  const requests = parseSessionRequests(rawInput);
  await runSession(config, requests);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
