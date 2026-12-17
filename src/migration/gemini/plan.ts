import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  expandHomePath,
  type OwnedKeyFileSpec,
  ownedKeyManifestsForProfile,
  type PointerEntry,
  pointersForProfile,
} from "../../install/rules.ts";
import { instructionBlockRepair } from "../../shared/instruction-block.ts";
import { pointerContentFor } from "../../shared/pointer-block.ts";
import { findLinkedPathInHome } from "../../shared/pointers.ts";
import { loadOwnedKeySpecs, mergeOwnedKeys } from "../../shared/owned-keys.ts";
import { findActiveLedgerDir, isPathPresent } from "../cutover/plan-shared.ts";
import { findStepLedgerDirs } from "../ledger/store.ts";
import {
  type EntryState,
  type LedgerRow,
  missingEntryState,
  statEntryState,
} from "../ledger/types.ts";

type GeminiCutoverGateCause =
  | "DOMAIN_MIGRATION_LEDGER_EXISTS"
  | "DOMAIN_MIGRATION_DESTINATION_REAL"
  | "DOMAIN_MIGRATION_PRECONDITION_FAILED";

export type GeminiCutoverGateFailure = {
  readonly ok: false;
  readonly causeCode: GeminiCutoverGateCause;
  readonly message: string;
  readonly detail: string;
};

type GeminiCutoverAction = "instruction-block" | "owned-keys";

export type PlannedGeminiCutover = {
  readonly ok: true;
  readonly rows: readonly LedgerRow[];
  readonly contentByDestination: ReadonlyMap<string, string>;
  readonly ownedKeySpec: OwnedKeyFileSpec;
  readonly counts: { readonly write: number; readonly unchanged: number };
};

type PrepareGeminiCutoverOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
};

type TargetPlan =
  | { readonly ok: true; readonly row: LedgerRow; readonly content: string }
  | {
      readonly ok: false;
      readonly causeCode: GeminiCutoverGateCause;
      readonly path: string;
      readonly reason: string;
      readonly repair: string;
    };

type TargetRefusal = Extract<TargetPlan, { readonly ok: false }>;

const revertRepair = "run setup migration revert gemini-cutover";

function refuse(
  causeCode: GeminiCutoverGateCause,
  path: string,
  reason: string,
  repair: string,
): TargetRefusal {
  return { ok: false, causeCode, path, reason, repair };
}

function strictUtf8(path: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    return null;
  }
}

function inspectDestination(
  destination: string,
  home: string,
): { readonly ok: true; readonly before: EntryState } | TargetRefusal {
  const linked = findLinkedPathInHome(destination, home);
  if (linked !== null) {
    return refuse(
      "DOMAIN_MIGRATION_DESTINATION_REAL",
      linked,
      `${linked} is a symlink on the way to ${destination}`,
      `replace ${linked} with a real file or folder`,
    );
  }
  const before = statEntryState(destination);
  if (before.kind !== "missing" && before.kind !== "file") {
    return refuse(
      "DOMAIN_MIGRATION_DESTINATION_REAL",
      destination,
      `${destination} is a ${before.kind}, not a regular file`,
      `move ${destination} aside`,
    );
  }
  const tempPath = `${destination}.setup-tmp`;
  if (isPathPresent(tempPath)) {
    return refuse(
      "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      tempPath,
      `leftover temporary path ${tempPath}`,
      `delete ${tempPath} after checking it holds nothing you need`,
    );
  }
  if (before.kind === "file" && strictUtf8(destination) === null) {
    return refuse(
      "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      destination,
      `${destination} is not UTF-8 text`,
      `rewrite ${destination} as UTF-8 text`,
    );
  }
  return { ok: true, before };
}

function rowFor(
  action: GeminiCutoverAction,
  destination: string,
  before: EntryState,
  current: string | null,
  content: string,
): TargetPlan {
  if (current === content) {
    return {
      ok: true,
      content,
      row: {
        step: "gemini-cutover",
        action,
        destination,
        before,
        after: before,
        state: "done",
      },
    };
  }
  return {
    ok: true,
    content,
    row: {
      step: "gemini-cutover",
      action,
      destination,
      before,
      after: {
        ...missingEntryState(),
        kind: "file",
        mode: before.mode ?? 0o600,
      },
      state: "planned",
    },
  };
}

function planInstructionBlock(
  entry: PointerEntry,
  home: string,
  repoRoot: string,
): TargetPlan {
  const destination = resolve(expandHomePath(entry.destination, home));
  const inspected = inspectDestination(destination, home);
  if (!inspected.ok) return inspected;
  const planned = pointerContentFor(
    entry,
    destination,
    resolve(repoRoot, entry.source),
  );
  if (!planned.ok) {
    return refuse(
      "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      destination,
      planned.reason,
      instructionBlockRepair,
    );
  }
  const current =
    inspected.before.kind === "file" ? strictUtf8(destination) : null;
  return rowFor(
    "instruction-block",
    destination,
    inspected.before,
    current,
    planned.content.toString(),
  );
}

function planOwnedKeys(spec: OwnedKeyFileSpec, home: string): TargetPlan {
  const destination = resolve(expandHomePath(spec.file, home));
  const inspected = inspectDestination(destination, home);
  if (!inspected.ok) return inspected;
  const merged = mergeOwnedKeys(spec, destination);
  const issue =
    merged.kind === "invalid" ? merged.reason : merged.structureIssue;
  if (merged.kind === "invalid" || issue !== null) {
    return refuse(
      "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      destination,
      `${destination}: ${issue ?? "unreadable"}`,
      `make ${destination} a JSON object whose setup-owned keys are objects, or move it aside`,
    );
  }
  if (!merged.mutated && !merged.missing) {
    return rowFor(
      "owned-keys",
      destination,
      inspected.before,
      merged.text,
      merged.text,
    );
  }
  return rowFor("owned-keys", destination, inspected.before, null, merged.text);
}

function gateFail(
  causeCode: GeminiCutoverGateCause,
  message: string,
  detail: string,
): GeminiCutoverGateFailure {
  return { ok: false, causeCode, message, detail };
}

function loadGeminiTargets(repoRoot: string):
  | {
      readonly ok: true;
      readonly entry: PointerEntry;
      readonly spec: OwnedKeyFileSpec;
    }
  | GeminiCutoverGateFailure {
  const entry = pointersForProfile("desktop").find(
    (item) => item.harness === "gemini" && item.placement === "block",
  );
  const loaded = loadOwnedKeySpecs(
    repoRoot,
    ownedKeyManifestsForProfile("desktop").filter(
      (item) => item.harness === "gemini",
    ),
  );
  const spec = loaded.ok ? loaded.specs[0] : undefined;
  if (entry === undefined || spec === undefined || spec.hooks.length > 0) {
    return gateFail(
      "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      "Refused: setup has no gemini instruction block pointer and one gemini owned-keys file holding keys only. Repair: restore the gemini entries in src/install/rules.ts and owned-key/gemini-hooks.json.",
      repoRoot,
    );
  }
  return { ok: true, entry, spec };
}

export function prepareGeminiCutover(
  options: PrepareGeminiCutoverOptions,
): PlannedGeminiCutover | GeminiCutoverGateFailure {
  const activeLedger = findActiveLedgerDir(
    findStepLedgerDirs(options.stateRoot, "gemini-cutover"),
  );
  if (activeLedger !== null) {
    return gateFail(
      "DOMAIN_MIGRATION_LEDGER_EXISTS",
      `Refused: an un-reverted gemini-cutover ledger already exists at ${activeLedger}. Repair: ${revertRepair} before applying again.`,
      activeLedger,
    );
  }
  const targets = loadGeminiTargets(options.repoRoot);
  if (!targets.ok) return targets;

  const planned = [
    planInstructionBlock(targets.entry, options.home, options.repoRoot),
    planOwnedKeys(targets.spec, options.home),
  ];
  const refusals = planned.filter((item) => !item.ok);
  const first = refusals[0];
  if (first !== undefined) {
    return gateFail(
      first.causeCode,
      `Refused: ${refusals.map((item) => item.reason).join("; ")}. Repair: ${refusals.map((item) => item.repair).join("; ")}, then run setup migration apply gemini-cutover again.`,
      refusals.map((item) => item.path).join(", "),
    );
  }
  const accepted = planned.filter((item) => item.ok);
  const rows = accepted.map((item) => item.row);
  const write = rows.filter((row) => row.state === "planned").length;
  return {
    ok: true,
    rows,
    contentByDestination: new Map(
      accepted.map((item) => [item.row.destination, item.content]),
    ),
    ownedKeySpec: targets.spec,
    counts: { write, unchanged: rows.length - write },
  };
}
