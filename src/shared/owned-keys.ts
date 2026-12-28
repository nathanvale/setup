import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CheckItemStatus,
  OwnedHookSpec,
  OwnedKeyCheckResult,
  OwnedKeyFileSpec,
  OwnedKeyInstallResult,
  OwnedKeyManifestEntry,
} from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";
import {
  containsModelProperty,
  countHookMatches,
  deepJsonEqual,
  getAtPointer,
  isPlainObject,
  mergeSpecIntoDoc,
  parseJsonPointer,
  validateDocStructureForSpec,
} from "./owned-key-doc.ts";
import type { LinkedHarnessDestination } from "./pointers.ts";
import {
  findLinkedPathInHome,
  isConflictingFileDestination,
  writeAtomicFile,
} from "./pointers.ts";

type OwnedKeyValidationError = {
  readonly source: string;
  readonly reason: string;
};

type OwnedKeyLoadResult =
  | { readonly ok: true; readonly specs: readonly OwnedKeyFileSpec[] }
  | { readonly ok: false; readonly errors: readonly OwnedKeyValidationError[] };

type InvalidSettingsJson = {
  readonly harness: OwnedKeyFileSpec["harness"];
  readonly destination: string;
  readonly reason: string;
};

function isMissingError(error: unknown): boolean {
  const code: unknown = Reflect.get(Object(error), "code");
  return code === "ENOENT" || code === "ENOTDIR";
}

function parseReplacesArray(rawReplaces: unknown): readonly string[] | null {
  if (rawReplaces === undefined) return [];
  if (!Array.isArray(rawReplaces)) return null;
  const replaces: string[] = [];
  for (const item of rawReplaces) {
    if (typeof item !== "string") return null;
    replaces.push(item);
  }
  return replaces;
}

function parseSingleOwnedHook(
  item: unknown,
  source: string,
  errors: OwnedKeyValidationError[],
): OwnedHookSpec | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    errors.push({ source, reason: "Each hook entry must be an object." });
    return null;
  }
  const event: unknown = Reflect.get(item, "event");
  const matcher: unknown = Reflect.get(item, "matcher");
  const command: unknown = Reflect.get(item, "command");
  const replaces = parseReplacesArray(Reflect.get(item, "replaces"));
  if (typeof event !== "string" || event.length === 0) {
    errors.push({ source, reason: "Hook entry requires a non-empty event." });
    return null;
  }
  if (
    matcher !== undefined &&
    (typeof matcher !== "string" || matcher.length === 0)
  ) {
    errors.push({
      source,
      reason: "Hook matcher must be a non-empty string when provided.",
    });
    return null;
  }
  if (typeof command !== "string" || command.length === 0) {
    errors.push({ source, reason: "Hook entry requires a non-empty command." });
    return null;
  }
  if (replaces === null) {
    errors.push({
      source,
      reason: "Hook replaces must be an array of strings.",
    });
    return null;
  }
  return matcher !== undefined
    ? { event, matcher, command, replaces }
    : { event, command, replaces };
}

function parseOwnedHooks(
  rawHooks: unknown,
  source: string,
  errors: OwnedKeyValidationError[],
): readonly OwnedHookSpec[] {
  if (rawHooks === undefined) return [];
  if (!Array.isArray(rawHooks)) {
    errors.push({ source, reason: "hooks must be an array." });
    return [];
  }
  const hooks: OwnedHookSpec[] = [];
  for (const item of rawHooks) {
    const parsed = parseSingleOwnedHook(item, source, errors);
    if (parsed !== null) hooks.push(parsed);
  }
  return hooks;
}

function validateOwnedKeysObject(
  rawKeys: unknown,
  source: string,
  errors: OwnedKeyValidationError[],
): Readonly<Record<string, unknown>> {
  if (rawKeys === undefined) return {};
  if (
    typeof rawKeys !== "object" ||
    rawKeys === null ||
    Array.isArray(rawKeys)
  ) {
    errors.push({ source, reason: "keys must be a JSON object." });
    return {};
  }
  const result: Record<string, unknown> = {};
  for (const [pointer, value] of Object.entries(rawKeys)) {
    const tokens = parseJsonPointer(pointer);
    if (tokens === null) {
      errors.push({ source, reason: `Invalid JSON Pointer key: ${pointer}` });
      continue;
    }
    if (tokens.includes("model") || containsModelProperty(value)) {
      errors.push({
        source,
        reason: `Owned-keys file may never name model (${pointer}).`,
      });
      continue;
    }
    result[pointer] = value;
  }
  return result;
}

function loadSingleOwnedKeySpec(
  repoRoot: string,
  entry: OwnedKeyManifestEntry,
  errors: OwnedKeyValidationError[],
): OwnedKeyFileSpec | null {
  const fullPath = join(repoRoot, entry.source);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fullPath, "utf8"));
  } catch {
    errors.push({
      source: entry.source,
      reason: "Owned-keys file is missing or not valid JSON.",
    });
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    errors.push({
      source: entry.source,
      reason: "Owned-keys file must contain a JSON object.",
    });
    return null;
  }
  const file: unknown = Reflect.get(parsed, "file");
  if (typeof file !== "string" || file.length === 0) {
    errors.push({
      source: entry.source,
      reason: "Owned-keys file requires a non-empty file path.",
    });
    return null;
  }
  const keys = validateOwnedKeysObject(
    Reflect.get(parsed, "keys"),
    entry.source,
    errors,
  );
  const hooks = parseOwnedHooks(
    Reflect.get(parsed, "hooks"),
    entry.source,
    errors,
  );
  return { harness: entry.harness, source: entry.source, file, keys, hooks };
}

export function loadOwnedKeySpecs(
  repoRoot: string,
  entries: readonly OwnedKeyManifestEntry[],
): OwnedKeyLoadResult {
  const errors: OwnedKeyValidationError[] = [];
  const specs: OwnedKeyFileSpec[] = [];
  for (const entry of entries) {
    const spec = loadSingleOwnedKeySpec(repoRoot, entry, errors);
    if (spec !== null) specs.push(spec);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, specs };
}

type TargetReadResult =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly doc: object }
  | { readonly kind: "invalid"; readonly reason: string };

function readSettingsJsonObject(filePath: string): TargetReadResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (isMissingError(error)) return { kind: "missing" };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "invalid", reason: "Target file is not valid JSON." };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "invalid", reason: "Target JSON root must be an object." };
  }
  return { kind: "ok", doc: parsed };
}

export function findLinkedOwnedKeyDestinations(
  specs: readonly OwnedKeyFileSpec[],
  home: string,
): readonly LinkedHarnessDestination[] {
  const linked: LinkedHarnessDestination[] = [];
  for (const spec of specs) {
    const destination = expandHomePath(spec.file, home);
    const linkedPath = findLinkedPathInHome(destination, home);
    if (linkedPath !== null) {
      linked.push({
        harness: spec.harness,
        destination: spec.file,
        linkedPath,
      });
    }
  }
  return linked;
}

export function findConflictingOwnedKeyPaths(
  specs: readonly OwnedKeyFileSpec[],
  home: string,
): readonly string[] {
  const conflicts: string[] = [];
  for (const spec of specs) {
    const destination = expandHomePath(spec.file, home);
    if (isConflictingFileDestination(destination, home)) {
      conflicts.push(destination);
    }
  }
  return conflicts;
}

export function findInvalidOwnedKeyTargets(
  specs: readonly OwnedKeyFileSpec[],
  home: string,
): readonly InvalidSettingsJson[] {
  const invalid: InvalidSettingsJson[] = [];
  for (const spec of specs) {
    const destination = expandHomePath(spec.file, home);
    if (findLinkedPathInHome(destination, home) !== null) continue;
    const read = readSettingsJsonObject(destination);
    if (read.kind === "invalid") {
      invalid.push({
        harness: spec.harness,
        destination: spec.file,
        reason: read.reason,
      });
      continue;
    }
    if (read.kind === "ok") {
      const issue = validateDocStructureForSpec(read.doc, spec);
      if (issue !== null) {
        invalid.push({
          harness: spec.harness,
          destination: spec.file,
          reason: issue,
        });
      }
    }
  }
  return invalid;
}

function makeCheckResult(
  spec: OwnedKeyFileSpec,
  status: CheckItemStatus,
  driftedKeys: readonly string[],
  driftedHooks: readonly string[],
): OwnedKeyCheckResult {
  return {
    harness: spec.harness,
    destination: spec.file,
    source: spec.source,
    status,
    driftedKeys,
    driftedHooks,
  };
}

function allSpecItemsDrifted(
  spec: OwnedKeyFileSpec,
  status: "missing" | "different",
): OwnedKeyCheckResult {
  return makeCheckResult(
    spec,
    status,
    Object.keys(spec.keys),
    spec.hooks.map((hook) => `${hook.event}: ${hook.command}`),
  );
}

function findDriftedItemsInDoc(
  doc: object,
  spec: OwnedKeyFileSpec,
): {
  readonly driftedKeys: readonly string[];
  readonly driftedHooks: readonly string[];
} {
  const driftedKeys: string[] = [];
  for (const [pointer, expected] of Object.entries(spec.keys)) {
    const tokens = parseJsonPointer(pointer);
    if (tokens === null) continue;
    const found = getAtPointer(doc, tokens);
    if (!found.found || !deepJsonEqual(found.value, expected)) {
      driftedKeys.push(pointer);
    }
  }
  const driftedHooks = spec.hooks
    .filter((hook) => countHookMatches(doc, hook) !== 1)
    .map((hook) => `${hook.event}: ${hook.command}`);
  return { driftedKeys, driftedHooks };
}

function inspectSingleOwnedKeySpec(
  spec: OwnedKeyFileSpec,
  home: string,
): OwnedKeyCheckResult {
  const destination = expandHomePath(spec.file, home);
  if (findLinkedPathInHome(destination, home) !== null) {
    return makeCheckResult(spec, "linked", [], []);
  }
  let statIsFile: boolean;
  try {
    statIsFile = lstatSync(destination).isFile();
  } catch (error) {
    if (isMissingError(error)) return allSpecItemsDrifted(spec, "missing");
    throw error;
  }
  if (!statIsFile) return allSpecItemsDrifted(spec, "different");
  const read = readSettingsJsonObject(destination);
  if (read.kind !== "ok") return allSpecItemsDrifted(spec, "different");
  const { driftedKeys, driftedHooks } = findDriftedItemsInDoc(read.doc, spec);
  const status =
    driftedKeys.length === 0 && driftedHooks.length === 0
      ? "in-place"
      : "different";
  return makeCheckResult(spec, status, driftedKeys, driftedHooks);
}

export function inspectOwnedKeyEntries(
  specs: readonly OwnedKeyFileSpec[],
  home: string,
): readonly OwnedKeyCheckResult[] {
  return specs.map((spec) => inspectSingleOwnedKeySpec(spec, home));
}

export function allOwnedKeysInPlace(
  specs: readonly OwnedKeyFileSpec[],
  home: string,
): boolean {
  return specs.every(
    (spec) => inspectSingleOwnedKeySpec(spec, home).status === "in-place",
  );
}

type OwnedKeysMerge =
  | { readonly kind: "invalid"; readonly reason: string }
  | {
      readonly kind: "merged";
      readonly text: string;
      readonly missing: boolean;
      readonly mutated: boolean;
      readonly structureIssue: string | null;
    };

export function mergeOwnedKeys(
  spec: OwnedKeyFileSpec,
  sourcePath: string,
): OwnedKeysMerge {
  const read = readSettingsJsonObject(sourcePath);
  if (read.kind === "invalid") return { kind: "invalid", reason: read.reason };
  const missing = read.kind === "missing";
  const doc: object = missing ? {} : structuredClone(read.doc);
  if (!isPlainObject(doc)) {
    return { kind: "invalid", reason: "Target JSON root must be an object." };
  }
  const structureIssue = validateDocStructureForSpec(doc, spec);
  const mutated = mergeSpecIntoDoc(doc, spec);
  return {
    kind: "merged",
    text: `${JSON.stringify(doc, null, 2)}\n`,
    missing,
    mutated,
    structureIssue,
  };
}

export async function applyOwnedKeysFile(
  spec: OwnedKeyFileSpec,
  options: {
    readonly home: string;
    readonly destinationPath?: string;
    readonly sourcePath?: string;
  },
): Promise<OwnedKeyInstallResult> {
  const destination =
    options.destinationPath ?? expandHomePath(spec.file, options.home);
  const sourcePath = options.sourcePath ?? destination;
  const linkedPath = findLinkedPathInHome(destination, options.home);
  if (linkedPath !== null) {
    throw new Error(
      `Refused to write harness settings through link: ${linkedPath}`,
    );
  }
  const merged = mergeOwnedKeys(spec, sourcePath);
  if (merged.kind === "invalid") {
    throw new Error(merged.reason);
  }
  const missingTarget = merged.missing;
  const changed = missingTarget || sourcePath !== destination || merged.mutated;
  if (!changed) {
    return {
      harness: spec.harness,
      destination: spec.file,
      source: spec.source,
      status: "unchanged",
      changed: false,
    };
  }
  await writeAtomicFile(destination, merged.text);
  return {
    harness: spec.harness,
    destination: spec.file,
    source: spec.source,
    status: missingTarget ? "created" : "updated",
    changed: true,
  };
}
