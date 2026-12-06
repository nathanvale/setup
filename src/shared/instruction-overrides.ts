import { lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { expandHomePath } from "../install/rules.ts";
import { isPathInsideRoots } from "../migration/rules.ts";
import {
  isMissingError,
  resolvePathSafely,
  resolvePathWithReason,
} from "./filesystem.ts";
import { isPlainObject } from "./owned-key-doc.ts";

type InstructionOverrideStatus = "absent" | "present" | "unreadable";

export type InstructionOverrideCheckResult = {
  readonly harness: "codex" | "pi";
  readonly path: string;
  readonly status: InstructionOverrideStatus;
};

export type PiSkillPathCheckResult =
  | {
      readonly entry: string;
      readonly resolvedPath: string;
      readonly status: "in-place";
    }
  | {
      readonly entry: string;
      readonly resolvedPath: string;
      readonly status: "in-dotfiles";
    }
  | {
      readonly entry: string;
      readonly resolvedPath: null;
      readonly status: "unresolvable";
      readonly reason: string;
    };

type PiSettingsInspectFailure = {
  readonly kind: "unreadable" | "invalid-json" | "invalid-shape";
  readonly filePath: string;
  readonly reason: string;
};

type PiSkillPathsInspectResult =
  | {
      readonly ok: true;
      readonly skillPaths: readonly PiSkillPathCheckResult[];
    }
  | {
      readonly ok: false;
      readonly failure: PiSettingsInspectFailure;
    };

export const instructionOverrideRepair = "Remove or rename the override file";

export const piSkillPathRepair =
  "Edit the entry in ~/.pi/agent/settings.json (or with Pi's /settings)";

export const piSkillPathResolveRepair =
  "Fix or remove the entry in ~/.pi/agent/settings.json, then run setup check again.";

export const piSettingsRepair =
  "Fix or restore ~/.pi/agent/settings.json so it is readable JSON with a string[] skills field, then run setup check again.";

const piSettingsDisplayPath = "~/.pi/agent/settings.json";

function inspectOverrideFile(filePath: string): InstructionOverrideStatus {
  try {
    lstatSync(filePath);
    return "present";
  } catch (error) {
    return isMissingError(error) ? "absent" : "unreadable";
  }
}

function resolveCodexOverrideTarget(
  home: string,
  codexHome: string | undefined,
): { readonly filePath: string; readonly displayPath: string } {
  const trimmed = codexHome?.trim();
  if (trimmed !== undefined && trimmed.length > 0) {
    const resolvedDir = resolve(expandHomePath(trimmed, home));
    const filePath = join(resolvedDir, "AGENTS.override.md");
    return { filePath, displayPath: filePath };
  }
  return {
    filePath: join(home, ".codex", "AGENTS.override.md"),
    displayPath: "~/.codex/AGENTS.override.md",
  };
}

export function inspectInstructionOverrides(options: {
  readonly home: string;
  readonly codexHome?: string;
}): readonly InstructionOverrideCheckResult[] {
  const codexTarget = resolveCodexOverrideTarget(
    options.home,
    options.codexHome,
  );
  const piFilePath = join(options.home, ".pi", "agent", "AGENTS.override.md");
  return [
    {
      harness: "codex",
      path: codexTarget.displayPath,
      status: inspectOverrideFile(codexTarget.filePath),
    },
    {
      harness: "pi",
      path: "~/.pi/agent/AGENTS.override.md",
      status: inspectOverrideFile(piFilePath),
    },
  ];
}

function piSettingsFailure(
  kind: PiSettingsInspectFailure["kind"],
  reason: string,
): PiSkillPathsInspectResult {
  return {
    ok: false,
    failure: {
      kind,
      filePath: piSettingsDisplayPath,
      reason,
    },
  };
}

function readPiSettingsText(
  settingsPath: string,
):
  | { readonly state: "absent" }
  | { readonly state: "loaded"; readonly text: string }
  | { readonly state: "failed"; readonly result: PiSkillPathsInspectResult } {
  try {
    lstatSync(settingsPath);
  } catch (error) {
    if (isMissingError(error)) return { state: "absent" };
    return {
      state: "failed",
      result: piSettingsFailure(
        "unreadable",
        `could not inspect ${piSettingsDisplayPath}`,
      ),
    };
  }
  let targetStat: ReturnType<typeof statSync>;
  try {
    targetStat = statSync(settingsPath);
  } catch (error) {
    const reason = isMissingError(error)
      ? `${piSettingsDisplayPath} is a broken symlink`
      : `could not access ${piSettingsDisplayPath}`;
    return {
      state: "failed",
      result: piSettingsFailure("unreadable", reason),
    };
  }
  if (!targetStat.isFile()) {
    return {
      state: "failed",
      result: piSettingsFailure(
        "unreadable",
        `${piSettingsDisplayPath} is not a regular file`,
      ),
    };
  }
  try {
    return { state: "loaded", text: readFileSync(settingsPath, "utf8") };
  } catch {
    return {
      state: "failed",
      result: piSettingsFailure(
        "unreadable",
        `could not read ${piSettingsDisplayPath}`,
      ),
    };
  }
}

function parsePiSettingsSkills(
  text: string,
):
  | { readonly ok: true; readonly skills: readonly string[] }
  | { readonly ok: false; readonly result: PiSkillPathsInspectResult } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      result: piSettingsFailure(
        "invalid-json",
        `${piSettingsDisplayPath} is not valid JSON`,
      ),
    };
  }
  if (!isPlainObject(parsed) || typeof parsed !== "object" || parsed === null) {
    return {
      ok: false,
      result: piSettingsFailure(
        "invalid-shape",
        `${piSettingsDisplayPath} must be a JSON object`,
      ),
    };
  }
  if (!Object.hasOwn(parsed, "skills")) {
    return { ok: true, skills: [] };
  }
  const rawSkills: unknown = Reflect.get(parsed, "skills");
  if (rawSkills === undefined) {
    return { ok: true, skills: [] };
  }
  if (!Array.isArray(rawSkills)) {
    return {
      ok: false,
      result: piSettingsFailure(
        "invalid-shape",
        `${piSettingsDisplayPath} skills must be an array of strings`,
      ),
    };
  }
  const skills: string[] = [];
  for (const item of rawSkills) {
    if (typeof item !== "string") {
      return {
        ok: false,
        result: piSettingsFailure(
          "invalid-shape",
          `${piSettingsDisplayPath} skills entries must all be strings`,
        ),
      };
    }
    skills.push(item);
  }
  return { ok: true, skills };
}

function resolveDotfilesRoots(home: string): readonly string[] {
  const roots = new Set<string>();
  const resolvedDotfiles = resolvePathSafely(join(home, "code", "dotfiles"));
  if (resolvedDotfiles !== null) roots.add(resolvedDotfiles);
  const resolvedHome = resolvePathSafely(home);
  if (resolvedHome !== null) {
    roots.add(join(resolvedHome, "code", "dotfiles"));
  }
  return [...roots];
}

function classifyPiSkillEntry(
  entry: string,
  home: string,
  piAgentDir: string,
  dotfilesRoots: readonly string[],
): PiSkillPathCheckResult {
  const expanded = expandHomePath(entry, home);
  const candidate = isAbsolute(expanded)
    ? expanded
    : resolve(piAgentDir, expanded);
  const resolved = resolvePathWithReason(candidate);
  if (!resolved.ok) {
    return {
      entry,
      resolvedPath: null,
      status: "unresolvable",
      reason: resolved.reason,
    };
  }
  return {
    entry,
    resolvedPath: resolved.resolvedPath,
    status: isPathInsideRoots(resolved.resolvedPath, dotfilesRoots)
      ? "in-dotfiles"
      : "in-place",
  };
}

export function inspectPiSkillPaths(home: string): PiSkillPathsInspectResult {
  const piAgentDir = join(home, ".pi", "agent");
  const settingsPath = join(piAgentDir, "settings.json");
  const read = readPiSettingsText(settingsPath);
  if (read.state === "absent") {
    return { ok: true, skillPaths: [] };
  }
  if (read.state === "failed") {
    return read.result;
  }
  const parsed = parsePiSettingsSkills(read.text);
  if (!parsed.ok) {
    return parsed.result;
  }
  const dotfilesRoots = resolveDotfilesRoots(home);
  return {
    ok: true,
    skillPaths: parsed.skills.map((entry) =>
      classifyPiSkillEntry(entry, home, piAgentDir, dotfilesRoots),
    ),
  };
}

export function formatInstructionOverridesFinding(
  overrides: readonly InstructionOverrideCheckResult[],
): string {
  const active = overrides.filter((item) => item.status !== "absent");
  if (active.length === 0) return "";
  return ` Instruction override(s): ${active
    .map((item) => `${item.path} (${item.status})`)
    .join(", ")}.`;
}

export function formatPiSkillPathsFinding(
  skillPaths: readonly PiSkillPathCheckResult[],
): string {
  const offending = skillPaths.filter((item) => item.status === "in-dotfiles");
  if (offending.length === 0) return "";
  return ` Pi skill path(s) inside dotfiles: ${offending
    .map((item) => `${item.entry} -> ${item.resolvedPath}`)
    .join(", ")}.`;
}

export function formatPiSkillPathResolveFinding(
  skillPaths: readonly PiSkillPathCheckResult[],
): string {
  const unresolvable = skillPaths.filter(
    (item) => item.status === "unresolvable",
  );
  if (unresolvable.length === 0) return "";
  return ` Pi skill path(s) could not be resolved: ${unresolvable
    .map((item) => `${item.entry} (${item.reason})`)
    .join(", ")}.`;
}

export function formatPiSettingsInspectFailure(
  profile: string,
  failure: PiSettingsInspectFailure,
): string {
  return `Setup check could not inspect Pi settings for ${profile} (${failure.reason}). Repair: ${piSettingsRepair}`;
}
