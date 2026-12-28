const instructionBlockStart = "<!-- setup:instructions -->";
const instructionBlockClose = "<!-- /setup:instructions -->";

export const instructionBlockRepair = `edit the file so it holds at most one ${instructionBlockStart} line followed later by one ${instructionBlockClose} line, or delete both marker lines and the text between them`;

type InstructionBlockState =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly block: string;
      readonly before: string;
      readonly after: string;
    }
  | { readonly kind: "malformed"; readonly reason: string };

function withoutReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function markerIndexes(lines: readonly string[], marker: string): number[] {
  return lines.flatMap((line, index) =>
    withoutReturn(line) === marker ? [index] : [],
  );
}

function malformed(cause: string): InstructionBlockState {
  return { kind: "malformed", reason: cause };
}

export function readInstructionBlock(text: string): InstructionBlockState {
  const lines = text.split("\n");
  const starts = markerIndexes(lines, instructionBlockStart);
  const ends = markerIndexes(lines, instructionBlockClose);
  if (starts.length === 0 && ends.length === 0) {
    return { kind: "absent" };
  }
  const start = starts[0];
  const end = ends[0];
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    start === undefined ||
    end === undefined
  ) {
    return malformed(
      `The setup instruction block needs exactly one ${instructionBlockStart} line and one ${instructionBlockClose} line, and has ${String(starts.length)} and ${String(ends.length)}.`,
    );
  }
  if (end < start) {
    return malformed("The setup instruction block ends before it begins.");
  }
  return {
    kind: "present",
    block: `${lines.slice(start, end + 1).join("\n")}\n`,
    before: lines.slice(0, start).join("\n") + (start > 0 ? "\n" : ""),
    after: lines.slice(end + 1).join("\n"),
  };
}

export function instructionBlockText(body: string): string {
  const terminated = body.endsWith("\n") ? body : `${body}\n`;
  return `${instructionBlockStart}\n${terminated}${instructionBlockClose}\n`;
}

type InstructionBlockResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

export function withInstructionBlock(
  current: string | null,
  block: string,
): InstructionBlockResult {
  if (current === null || current.length === 0) {
    return { ok: true, text: block };
  }
  const reading = readInstructionBlock(current);
  if (reading.kind === "malformed") {
    return { ok: false, reason: reading.reason };
  }
  if (reading.kind === "present") {
    return { ok: true, text: `${reading.before}${block}${reading.after}` };
  }
  return { ok: true, text: `${block}\n${current}` };
}
