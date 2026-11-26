import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export type ScanLogSafetyResult =
  | { readonly ok: true; readonly logPath: string }
  | {
      readonly ok: false;
      readonly unsafePath: string;
      readonly reason:
        | "symlink"
        | "not-a-directory"
        | "not-a-regular-file"
        | "unreadable";
    };

function errorCode(error: unknown): string | null {
  const code: unknown = Reflect.get(Object(error), "code");
  return typeof code === "string" ? code : null;
}

export function inspectScanLogSafety(stateRoot: string): ScanLogSafetyResult {
  const logPath = join(stateRoot, "scan-log.jsonl");
  try {
    const dirStat = lstatSync(stateRoot);
    if (dirStat.isSymbolicLink()) {
      return { ok: false, unsafePath: stateRoot, reason: "symlink" };
    }
    if (!dirStat.isDirectory()) {
      return { ok: false, unsafePath: stateRoot, reason: "not-a-directory" };
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: true, logPath };
    }
    return { ok: false, unsafePath: stateRoot, reason: "unreadable" };
  }

  try {
    const fileStat = lstatSync(logPath);
    if (fileStat.isSymbolicLink()) {
      return { ok: false, unsafePath: logPath, reason: "symlink" };
    }
    if (!fileStat.isFile()) {
      return { ok: false, unsafePath: logPath, reason: "not-a-regular-file" };
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: true, logPath };
    }
    return { ok: false, unsafePath: logPath, reason: "unreadable" };
  }

  return { ok: true, logPath };
}

function writeCompleteBuffer(fd: number, payload: Buffer): void {
  let offset = 0;
  while (offset < payload.length) {
    const written = writeSync(fd, payload, offset, payload.length - offset);
    if (written <= 0) {
      throw new Error("Short write while appending scan log.");
    }
    offset += written;
  }
}

export function appendScanLogLine(stateRoot: string, line: string): string {
  const safety = inspectScanLogSafety(stateRoot);
  if (!safety.ok) {
    throw new Error(
      `Unsafe scan log path ${safety.unsafePath} (${safety.reason}).`,
    );
  }
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const postMkdirSafety = inspectScanLogSafety(stateRoot);
  if (!postMkdirSafety.ok) {
    throw new Error(
      `Unsafe scan log path ${postMkdirSafety.unsafePath} (${postMkdirSafety.reason}).`,
    );
  }

  const flags =
    constants.O_WRONLY |
    constants.O_APPEND |
    constants.O_CREAT |
    constants.O_NOFOLLOW;
  const fd = openSync(postMkdirSafety.logPath, flags, 0o600);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(
        `Scan log path ${postMkdirSafety.logPath} is not a file.`,
      );
    }
    writeCompleteBuffer(fd, Buffer.from(`${line}\n`, "utf8"));
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }

  return postMkdirSafety.logPath;
}

export function confirmScanLogAppend(
  stateRoot: string,
  expectedLine: string,
): { readonly confirmed: boolean; readonly content: string } {
  const safety = inspectScanLogSafety(stateRoot);
  if (!safety.ok) return { confirmed: false, content: "" };
  try {
    const stat = lstatSync(safety.logPath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      (stat.mode & 0o777) !== 0o600
    ) {
      return { confirmed: false, content: "" };
    }
    const content = readFileSync(safety.logPath, "utf8");
    return { confirmed: content.endsWith(`${expectedLine}\n`), content };
  } catch {
    return { confirmed: false, content: "" };
  }
}
