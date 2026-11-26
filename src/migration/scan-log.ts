import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ScanLogEntry } from "./rules.ts";

export function appendAndReadScanLog(
  stateRoot: string,
  entry: ScanLogEntry,
): { readonly logPath: string; readonly logContent: string } {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const logPath = join(stateRoot, "scan-log.jsonl");
  const existed = existsSync(logPath);
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (!existed) {
    chmodSync(logPath, 0o600);
  }
  return { logPath, logContent: readFileSync(logPath, "utf8") };
}
