import { lstatSync, readFileSync } from "node:fs";
import type { HarnessName, PointerEntry } from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";
import {
  readInstructionBlock,
  instructionBlockText,
  withInstructionBlock,
} from "./instruction-block.ts";

type MalformedPointerBlock = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly reason: string;
};

function readRegularFileText(filePath: string): string | null {
  try {
    if (!lstatSync(filePath).isFile()) return null;
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  return readFileSync(filePath, "utf8");
}

export function isInstructionBlockInPlace(
  destination: string,
  source: string,
): boolean {
  const text = readRegularFileText(destination);
  if (text === null) return false;
  const reading = readInstructionBlock(text);
  return (
    reading.kind === "present" &&
    reading.block === instructionBlockText(readFileSync(source, "utf8"))
  );
}

export function findMalformedPointerBlocks(
  entries: readonly PointerEntry[],
  home: string,
): readonly MalformedPointerBlock[] {
  const malformed: MalformedPointerBlock[] = [];
  for (const entry of entries) {
    if (entry.placement !== "block") continue;
    const text = readRegularFileText(expandHomePath(entry.destination, home));
    if (text === null) continue;
    const reading = readInstructionBlock(text);
    if (reading.kind === "malformed") {
      malformed.push({
        harness: entry.harness,
        destination: entry.destination,
        reason: reading.reason,
      });
    }
  }
  return malformed;
}

export function pointerContentFor(
  entry: PointerEntry,
  destination: string,
  source: string,
):
  | { readonly ok: true; readonly content: Buffer | string }
  | { readonly ok: false; readonly reason: string } {
  if (entry.placement === "file") {
    return { ok: true, content: readFileSync(source) };
  }
  const edited = withInstructionBlock(
    readRegularFileText(destination),
    instructionBlockText(readFileSync(source, "utf8")),
  );
  return edited.ok
    ? { ok: true, content: edited.text }
    : { ok: false, reason: `${destination}: ${edited.reason}` };
}
