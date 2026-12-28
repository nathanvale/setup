import { lstatSync, readFileSync } from "node:fs";
import type { HarnessName, PointerEntry } from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";
import {
  instructionBlockRepair,
  readInstructionBlock,
  instructionBlockText,
  withInstructionBlock,
} from "./instruction-block.ts";

type MalformedPointerBlock = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly reason: string;
  readonly repair: string;
};

type PointerFileText =
  | { readonly kind: "absent" }
  | { readonly kind: "text"; readonly text: string; readonly bytes: Buffer }
  | { readonly kind: "not-utf8" };

const notUtf8Reason = "the file is not UTF-8 text";
const notUtf8Repair = "rewrite the file as UTF-8 text";

export function readPointerFileText(filePath: string): PointerFileText {
  try {
    if (!lstatSync(filePath).isFile()) return { kind: "absent" };
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw error;
  }
  try {
    const bytes = readFileSync(filePath);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { kind: "text", text, bytes };
  } catch (error) {
    if (error instanceof TypeError) return { kind: "not-utf8" };
    throw error;
  }
}

export function isInstructionBlockInPlace(
  destination: string,
  source: string,
): boolean {
  const read = readPointerFileText(destination);
  if (read.kind !== "text") return false;
  const reading = readInstructionBlock(read.text);
  return (
    reading.kind === "present" &&
    reading.block === instructionBlockText(readFileSync(source, "utf8"))
  );
}

function blockFileProblem(
  destination: string,
): { readonly reason: string; readonly repair: string } | null {
  const read = readPointerFileText(destination);
  if (read.kind === "absent") return null;
  if (read.kind === "not-utf8") {
    return { reason: notUtf8Reason, repair: notUtf8Repair };
  }
  const reading = readInstructionBlock(read.text);
  return reading.kind === "malformed"
    ? { reason: reading.reason, repair: instructionBlockRepair }
    : null;
}

export function findMalformedPointerBlocks(
  entries: readonly PointerEntry[],
  home: string,
): readonly MalformedPointerBlock[] {
  return entries.flatMap((entry) => {
    if (entry.placement !== "block") return [];
    const problem = blockFileProblem(expandHomePath(entry.destination, home));
    return problem === null
      ? []
      : [
          {
            harness: entry.harness,
            destination: entry.destination,
            ...problem,
          },
        ];
  });
}

export function pointerContentFor(
  entry: PointerEntry,
  destination: string,
  source: string,
):
  | { readonly ok: true; readonly content: Buffer | string }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly repair: string;
    } {
  if (entry.placement === "file") {
    return { ok: true, content: readFileSync(source) };
  }
  const read = readPointerFileText(destination);
  if (read.kind === "not-utf8") {
    return {
      ok: false,
      reason: `${destination}: ${notUtf8Reason}`,
      repair: notUtf8Repair,
    };
  }
  const edited = withInstructionBlock(
    read.kind === "text" ? read.text : null,
    instructionBlockText(readFileSync(source, "utf8")),
  );
  return edited.ok
    ? { ok: true, content: edited.text }
    : {
        ok: false,
        reason: `${destination}: ${edited.reason}`,
        repair: instructionBlockRepair,
      };
}
