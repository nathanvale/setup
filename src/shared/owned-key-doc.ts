import type { OwnedHookSpec, OwnedKeyFileSpec } from "../install/rules.ts";

export function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => deepJsonEqual(item, right[index]))
    );
  }
  if (
    typeof left === "object" &&
    left !== null &&
    !Array.isArray(left) &&
    typeof right === "object" &&
    right !== null &&
    !Array.isArray(right)
  ) {
    const leftEntries = Object.entries(left);
    if (leftEntries.length !== Object.keys(right).length) return false;
    return leftEntries.every(
      ([key, value]) =>
        Object.hasOwn(right, key) &&
        deepJsonEqual(value, Reflect.get(right, key)),
    );
  }
  return false;
}

const forbiddenSegments = new Set(["__proto__", "constructor", "prototype"]);

export function parseJsonPointer(pointer: string): readonly string[] | null {
  if (!pointer.startsWith("/") || pointer.length < 2) return null;
  const rawSegments = pointer.slice(1).split("/");
  const segments: string[] = [];
  for (const raw of rawSegments) {
    if (/~(?![01])/.test(raw)) return null;
    const decoded = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (decoded.length === 0 || forbiddenSegments.has(decoded)) return null;
    segments.push(decoded);
  }
  return segments;
}

export function containsModelProperty(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsModelProperty);
  }
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(
    ([key, entry]) => key === "model" || containsModelProperty(entry),
  );
}

export function getAtPointer(
  doc: object,
  tokens: readonly string[],
): { readonly found: boolean; readonly value: unknown } {
  let current: unknown = doc;
  for (const token of tokens) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, token)
    ) {
      return { found: false, value: undefined };
    }
    current = Reflect.get(current, token);
  }
  return { found: true, value: current };
}

function canSetPointer(doc: object, tokens: readonly string[]): boolean {
  let current: unknown = doc;
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current)
    ) {
      return false;
    }
    if (!Object.hasOwn(current, token)) return true;
    const next: unknown = Reflect.get(current, token);
    if (next === undefined) return true;
    if (!isPlainObject(next)) return false;
    current = next;
  }
  return isPlainObject(current);
}

export function setAtPointer(
  doc: object,
  tokens: readonly string[],
  expected: unknown,
): boolean {
  let current: object = doc;
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    const next: unknown = Object.hasOwn(current, token)
      ? Reflect.get(current, token)
      : undefined;
    if (typeof next === "object" && next !== null && !Array.isArray(next)) {
      current = next;
    } else {
      const created: Record<string, unknown> = {};
      Reflect.set(current, token, created);
      current = created;
    }
  }
  const leaf = tokens[tokens.length - 1];
  if (leaf === undefined) return false;
  if (
    Object.hasOwn(current, leaf) &&
    deepJsonEqual(Reflect.get(current, leaf), expected)
  ) {
    return false;
  }
  Reflect.set(current, leaf, structuredClone(expected));
  return true;
}

function groupMatchesMatcher(
  group: object,
  matcher: string | undefined,
): boolean {
  if (matcher === undefined) return true;
  return Reflect.get(group, "matcher") === matcher;
}

function countGroupHookMatches(
  group: unknown,
  command: string,
  matcher: string | undefined,
): number {
  if (typeof group !== "object" || group === null || Array.isArray(group)) {
    return 0;
  }
  if (!groupMatchesMatcher(group, matcher)) return 0;
  const entries: unknown = Reflect.get(group, "hooks");
  if (Array.isArray(entries)) {
    return entries.filter(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry === "object" &&
        entry !== null &&
        Reflect.get(entry, "command") === command,
    ).length;
  }
  return Reflect.get(group, "command") === command ? 1 : 0;
}

export function countHookMatches(doc: object, hook: OwnedHookSpec): number {
  const hooksObj: unknown = Object.hasOwn(doc, "hooks")
    ? Reflect.get(doc, "hooks")
    : undefined;
  if (
    typeof hooksObj !== "object" ||
    hooksObj === null ||
    Array.isArray(hooksObj)
  ) {
    return 0;
  }
  const groups: unknown = Object.hasOwn(hooksObj, hook.event)
    ? Reflect.get(hooksObj, hook.event)
    : undefined;
  if (!Array.isArray(groups)) return 0;
  let total = 0;
  for (const group of groups) {
    total += countGroupHookMatches(group, hook.command, hook.matcher);
  }
  return total;
}

function hasCompatibleHooksShape(doc: object, hook: OwnedHookSpec): boolean {
  const hooksObj: unknown = Object.hasOwn(doc, "hooks")
    ? Reflect.get(doc, "hooks")
    : undefined;
  if (hooksObj === undefined) return true;
  if (
    typeof hooksObj !== "object" ||
    hooksObj === null ||
    Array.isArray(hooksObj)
  ) {
    return false;
  }
  const groups: unknown = Object.hasOwn(hooksObj, hook.event)
    ? Reflect.get(hooksObj, hook.event)
    : undefined;
  return groups === undefined || Array.isArray(groups);
}

type HookOccurrence = {
  readonly groupIndex: number;
  readonly hookIndex: number | null;
};

function isCommandEntryMatch(entry: unknown, command: string): boolean {
  return (
    typeof entry === "object" &&
    entry !== null &&
    !Array.isArray(entry) &&
    Reflect.get(entry, "command") === command
  );
}

function collectGroupOccurrences(
  group: unknown,
  groupIndex: number,
  command: string,
  matcher: string | undefined,
): readonly HookOccurrence[] {
  if (
    typeof group !== "object" ||
    group === null ||
    Array.isArray(group) ||
    !groupMatchesMatcher(group, matcher)
  ) {
    return [];
  }
  const entries: unknown = Reflect.get(group, "hooks");
  if (!Array.isArray(entries)) {
    return Reflect.get(group, "command") === command
      ? [{ groupIndex, hookIndex: null }]
      : [];
  }
  const found: HookOccurrence[] = [];
  for (let hookIndex = 0; hookIndex < entries.length; hookIndex += 1) {
    if (isCommandEntryMatch(entries[hookIndex], command)) {
      found.push({ groupIndex, hookIndex });
    }
  }
  return found;
}

function findHookOccurrences(
  groups: readonly unknown[],
  command: string,
  matcher: string | undefined,
): readonly HookOccurrence[] {
  const occurrences: HookOccurrence[] = [];
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    occurrences.push(
      ...collectGroupOccurrences(
        groups[groupIndex],
        groupIndex,
        command,
        matcher,
      ),
    );
  }
  return occurrences;
}

function dedupeNestedGroup(
  group: object,
  entries: readonly unknown[],
  groupIndex: number,
  newGroupIndex: number,
  command: string,
  keep: HookOccurrence,
): { readonly keptGroup: object | null; readonly shiftedOtherCount: number } {
  const keptEntries: unknown[] = [];
  let shiftedOtherCount = 0;
  for (let hookIndex = 0; hookIndex < entries.length; hookIndex += 1) {
    const entry = entries[hookIndex];
    const isMatch = isCommandEntryMatch(entry, command);
    if (
      isMatch &&
      !(keep.groupIndex === groupIndex && keep.hookIndex === hookIndex)
    ) {
      continue;
    }
    if (
      !isMatch &&
      (newGroupIndex !== groupIndex || keptEntries.length !== hookIndex)
    ) {
      shiftedOtherCount += 1;
    }
    keptEntries.push(entry);
  }
  return {
    keptGroup: keptEntries.length > 0 ? { ...group, hooks: keptEntries } : null,
    shiftedOtherCount,
  };
}

function dedupeSingleGroup(
  group: unknown,
  groupIndex: number,
  newGroupIndex: number,
  command: string,
  matcher: string | undefined,
  keep: HookOccurrence,
): {
  readonly keptGroup: unknown;
  readonly keepSlot: boolean;
  readonly shiftedOtherCount: number;
} {
  const shifted = newGroupIndex !== groupIndex ? 1 : 0;
  if (
    typeof group !== "object" ||
    group === null ||
    Array.isArray(group) ||
    !groupMatchesMatcher(group, matcher)
  ) {
    return { keptGroup: group, keepSlot: true, shiftedOtherCount: shifted };
  }
  const entries: unknown = Reflect.get(group, "hooks");
  if (Array.isArray(entries)) {
    const deduped = dedupeNestedGroup(
      group,
      entries,
      groupIndex,
      newGroupIndex,
      command,
      keep,
    );
    return {
      keptGroup: deduped.keptGroup,
      keepSlot: deduped.keptGroup !== null,
      shiftedOtherCount: deduped.shiftedOtherCount,
    };
  }
  if (Reflect.get(group, "command") === command) {
    const keepThis = keep.groupIndex === groupIndex && keep.hookIndex === null;
    return { keptGroup: group, keepSlot: keepThis, shiftedOtherCount: 0 };
  }
  return { keptGroup: group, keepSlot: true, shiftedOtherCount: shifted };
}

function applyDeduplicationKeeping(
  groups: readonly unknown[],
  command: string,
  matcher: string | undefined,
  keep: HookOccurrence,
): { readonly result: unknown[]; readonly shiftedOtherCount: number } {
  const result: unknown[] = [];
  let shiftedOtherCount = 0;
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const step = dedupeSingleGroup(
      groups[groupIndex],
      groupIndex,
      result.length,
      command,
      matcher,
      keep,
    );
    shiftedOtherCount += step.shiftedOtherCount;
    if (step.keepSlot) result.push(step.keptGroup);
  }
  return { result, shiftedOtherCount };
}

function deduplicateHookEntries(
  groups: unknown[],
  command: string,
  matcher: string | undefined,
): unknown[] {
  const occurrences = findHookOccurrences(groups, command, matcher);
  const [first, ...rest] = occurrences;
  if (first === undefined || rest.length === 0) return groups;
  let best = applyDeduplicationKeeping(groups, command, matcher, first);
  for (const occurrence of rest) {
    const candidate = applyDeduplicationKeeping(
      groups,
      command,
      matcher,
      occurrence,
    );
    if (candidate.shiftedOtherCount < best.shiftedOtherCount) {
      best = candidate;
    }
  }
  return best.result;
}

function applyOwnedHook(doc: object, hook: OwnedHookSpec): boolean {
  const count = countHookMatches(doc, hook);
  if (count === 1) return false;
  const rawHooks: unknown = Object.hasOwn(doc, "hooks")
    ? Reflect.get(doc, "hooks")
    : undefined;
  let hooksObj: object;
  if (
    typeof rawHooks === "object" &&
    rawHooks !== null &&
    !Array.isArray(rawHooks)
  ) {
    hooksObj = rawHooks;
  } else {
    hooksObj = {};
    Reflect.set(doc, "hooks", hooksObj);
  }
  const existing: unknown = Object.hasOwn(hooksObj, hook.event)
    ? Reflect.get(hooksObj, hook.event)
    : undefined;
  const groups: unknown[] = Array.isArray(existing) ? existing : [];
  if (count === 0) {
    const entry = { type: "command", command: hook.command };
    groups.push(
      hook.matcher !== undefined
        ? { matcher: hook.matcher, hooks: [entry] }
        : { hooks: [entry] },
    );
    Reflect.set(hooksObj, hook.event, groups);
    return true;
  }
  Reflect.set(
    hooksObj,
    hook.event,
    deduplicateHookEntries(groups, hook.command, hook.matcher),
  );
  return true;
}

export function validateDocStructureForSpec(
  doc: object,
  spec: OwnedKeyFileSpec,
): string | null {
  for (const pointer of Object.keys(spec.keys)) {
    const tokens = parseJsonPointer(pointer);
    if (tokens === null || !canSetPointer(doc, tokens)) {
      return `Cannot merge owned key ${pointer} into non-object parent.`;
    }
  }
  for (const hook of spec.hooks) {
    if (!hasCompatibleHooksShape(doc, hook)) {
      return `Cannot merge owned hook ${hook.event} into malformed hooks structure.`;
    }
  }
  return null;
}

export function mergeSpecIntoDoc(doc: object, spec: OwnedKeyFileSpec): boolean {
  let changed = false;
  for (const [pointer, expected] of Object.entries(spec.keys)) {
    const tokens = parseJsonPointer(pointer);
    if (tokens !== null && setAtPointer(doc, tokens, expected)) {
      changed = true;
    }
  }
  for (const hook of spec.hooks) {
    if (applyOwnedHook(doc, hook)) {
      changed = true;
    }
  }
  return changed;
}
