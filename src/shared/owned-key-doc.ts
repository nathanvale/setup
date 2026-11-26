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

function setAtPointer(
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

function countGroupHookMatches(group: unknown, command: string): number {
  if (typeof group !== "object" || group === null || Array.isArray(group)) {
    return 0;
  }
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

function countHookMatchesForCommand(
  doc: object,
  event: string,
  command: string,
): number {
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
  const groups: unknown = Object.hasOwn(hooksObj, event)
    ? Reflect.get(hooksObj, event)
    : undefined;
  if (!Array.isArray(groups)) return 0;
  let total = 0;
  for (const group of groups) {
    total += countGroupHookMatches(group, command);
  }
  return total;
}

export function countHookMatches(doc: object, hook: OwnedHookSpec): number {
  return countHookMatchesForCommand(doc, hook.event, hook.command);
}

function hasSupersededHook(doc: object, hook: OwnedHookSpec): boolean {
  return hook.replaces.some(
    (command) => countHookMatchesForCommand(doc, hook.event, command) > 0,
  );
}

function replaceCommandInGroup(
  group: unknown,
  replacedSet: ReadonlySet<string>,
  targetCommand: string,
): unknown {
  if (typeof group !== "object" || group === null || Array.isArray(group)) {
    return group;
  }
  const entries: unknown = Reflect.get(group, "hooks");
  if (Array.isArray(entries)) {
    const updated: unknown[] = entries.map((entry: unknown): unknown => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        return entry;
      }
      const cmd: unknown = Reflect.get(entry, "command");
      return typeof cmd === "string" && replacedSet.has(cmd)
        ? { ...entry, command: targetCommand }
        : entry;
    });
    return { ...group, hooks: updated };
  }
  const cmd: unknown = Reflect.get(group, "command");
  if (typeof cmd === "string" && replacedSet.has(cmd)) {
    return { ...group, command: targetCommand };
  }
  return group;
}

export function replaceSupersededHooksInDoc(
  doc: object,
  spec: OwnedKeyFileSpec,
): boolean {
  let changed = false;
  for (const hook of spec.hooks) {
    if (hook.replaces.length === 0 || !hasSupersededHook(doc, hook)) continue;
    const hooksObj: unknown = Object.hasOwn(doc, "hooks")
      ? Reflect.get(doc, "hooks")
      : undefined;
    if (
      typeof hooksObj !== "object" ||
      hooksObj === null ||
      Array.isArray(hooksObj)
    ) {
      continue;
    }
    const groups: unknown = Object.hasOwn(hooksObj, hook.event)
      ? Reflect.get(hooksObj, hook.event)
      : undefined;
    if (!Array.isArray(groups)) continue;
    const replacedSet = new Set<string>(hook.replaces);
    const swapped = groups.map((group) =>
      replaceCommandInGroup(group, replacedSet, hook.command),
    );
    Reflect.set(
      hooksObj,
      hook.event,
      deduplicateHookEntries(swapped, hook.command),
    );
    changed = true;
  }
  return changed;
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

function filterGroupHooks(
  group: object,
  entries: unknown[],
  command: string,
  state: { kept: boolean },
): object | null {
  const filtered = entries.filter((entry) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      Reflect.get(entry, "command") !== command
    ) {
      return true;
    }
    if (!state.kept) {
      state.kept = true;
      return true;
    }
    return false;
  });
  return filtered.length > 0 ? { ...group, hooks: filtered } : null;
}

function deduplicateHookEntries(groups: unknown[], command: string): unknown[] {
  const state = { kept: false };
  const result: unknown[] = [];
  for (const group of groups) {
    if (typeof group !== "object" || group === null || Array.isArray(group)) {
      result.push(group);
      continue;
    }
    const entries: unknown = Reflect.get(group, "hooks");
    if (Array.isArray(entries)) {
      const updated = filterGroupHooks(group, entries, command, state);
      if (updated !== null) result.push(updated);
      continue;
    }
    if (Reflect.get(group, "command") === command) {
      if (!state.kept) {
        state.kept = true;
        result.push(group);
      }
      continue;
    }
    result.push(group);
  }
  return result;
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
    groups.push({ hooks: [{ type: "command", command: hook.command }] });
    Reflect.set(hooksObj, hook.event, groups);
    return true;
  }
  Reflect.set(
    hooksObj,
    hook.event,
    deduplicateHookEntries(groups, hook.command),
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
