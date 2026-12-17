export type Profile = "desktop" | "server" | "shell";

export type HarnessName = "claude" | "codex" | "gemini" | "pi";

export type CheckItemStatus = "in-place" | "missing" | "different" | "linked";

export type SeedCheckStatus = "present" | "missing" | "linked";

type SeedInstallStatus = "created" | "present";

export type InstallItemStatus =
  | "created"
  | "updated"
  | "replaced"
  | "unchanged";

export const linkGroups = [
  "shell",
  "app-config",
  "vscode",
  "local-bin",
] as const;

export type LinkGroup = (typeof linkGroups)[number];

export const linkGroupWatchedPlaces: Readonly<
  Record<LinkGroup, readonly string[]>
> = {
  shell: [],
  "app-config": ["~/.config", "~/Documents/superwhisper"],
  vscode: ["~/Library/Application Support/Code/User", "~/.vscode/extensions"],
  "local-bin": ["~/.local/bin"],
};

export type LinkEntry = {
  readonly group: LinkGroup;
  readonly profiles: readonly Profile[];
  readonly destination: string;
  readonly source: string;
};

export type SeedEntry = {
  readonly profiles: readonly Profile[];
  readonly destination: string;
  readonly source: string;
};

export type SeedCheckResult = {
  readonly destination: string;
  readonly source: string;
  readonly status: SeedCheckStatus;
};

export type SeedInstallResult = {
  readonly destination: string;
  readonly source: string;
  readonly status: SeedInstallStatus;
  readonly changed: boolean;
};

type PointerKind = "file" | "block";

export type PointerEntry = {
  readonly harness: HarnessName;
  readonly placement: PointerKind;
  readonly destination: string;
  readonly source: string;
};

export type CheckItemResult = {
  readonly destination: string;
  readonly source: string;
  readonly status: CheckItemStatus;
};

type PointerCheckStatus = CheckItemStatus | "missing-target";

export type PointerCheckResult = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly source: string;
  readonly status: PointerCheckStatus;
  readonly missingTargets?: readonly string[];
  readonly dotfilesTargets?: readonly string[];
};

export type PointerInstallResult = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly source: string;
  readonly status: InstallItemStatus;
  readonly changed: boolean;
};

export type OwnedKeyManifestEntry = {
  readonly harness: HarnessName;
  readonly source: string;
};

export type OwnedHookSpec = {
  readonly event: string;
  readonly matcher?: string;
  readonly command: string;
  readonly replaces: readonly string[];
};

export type OwnedKeyFileSpec = {
  readonly harness: HarnessName;
  readonly source: string;
  readonly file: string;
  readonly keys: Readonly<Record<string, unknown>>;
  readonly hooks: readonly OwnedHookSpec[];
};

export type OwnedKeyCheckResult = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly source: string;
  readonly status: CheckItemStatus;
  readonly driftedKeys: readonly string[];
  readonly driftedHooks: readonly string[];
};

export type OwnedKeyInstallResult = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly source: string;
  readonly status: InstallItemStatus;
  readonly changed: boolean;
};

const ownedKeyManifests: readonly OwnedKeyManifestEntry[] = [
  {
    harness: "claude",
    source: "owned-key/claude-settings.json",
  },
  {
    harness: "codex",
    source: "owned-key/codex-hooks.json",
  },
  {
    harness: "gemini",
    source: "owned-key/gemini-hooks.json",
  },
];

const instructionPointers: readonly PointerEntry[] = [
  {
    harness: "claude",
    placement: "file",
    destination: "~/.claude/CLAUDE.md",
    source: "pointer/claude/CLAUDE.md",
  },
  {
    harness: "codex",
    placement: "file",
    destination: "~/.codex/AGENTS.md",
    source: "pointer/codex/AGENTS.md",
  },
  {
    harness: "gemini",
    placement: "block",
    destination: "~/.gemini/GEMINI.md",
    source: "pointer/gemini/GEMINI.md",
  },
  {
    harness: "pi",
    placement: "file",
    destination: "~/.pi/agent/AGENTS.md",
    source: "pointer/pi/AGENTS.md",
  },
];

export const profileOption = {
  name: "--profile",
  aliases: [],
  summary:
    "Select the machine profile (defaults to desktop on macOS, shell on Linux).",
  required: false,
  repeatable: false,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 32,
    choices: ["desktop", "server", "shell"],
    pattern: null,
  },
} as const;

export const backupOption = {
  name: "--backup",
  aliases: [],
  summary:
    "Back up conflicting regular files at link destinations before linking.",
  required: false,
  repeatable: false,
  value: null,
} as const;

const validProfiles = new Set<string>(["desktop", "server", "shell"]);
const validLedgerSteps = new Set<string>([
  "config-split",
  "gemini-cutover",
  "harness-cutover",
  "layer-cutover",
]);
const validLedgerActions = new Set<string>([
  "link",
  "move-link",
  "move",
  "rename",
  "real-folder",
  "file",
  "codex-key",
  "launch-agent",
  "instruction-block",
  "owned-keys",
]);
const validLedgerStates = new Set<string>(["planned", "started", "done"]);

function toProfile(value: unknown): Profile | null {
  if (value === "desktop" || value === "server" || value === "shell") {
    return value;
  }
  return null;
}

export function resolveProfile(
  raw: string | undefined,
  platform: string,
): Profile {
  const parsed = toProfile(raw);
  if (parsed !== null) return parsed;
  return platform === "darwin" ? "desktop" : "shell";
}

export function plannedStepsForProfile(profile: Profile): readonly string[] {
  return profile === "shell"
    ? [
        "mise install",
        "link-map",
        "seeds",
        "pointers",
        "owned-keys",
        "instruction-repos",
      ]
    : [
        "brew bundle",
        "mise install",
        "link-map",
        "seeds",
        "pointers",
        "owned-keys",
        "codex-marketplaces",
        "instruction-repos",
        "app-repos",
      ];
}

export function pointersForProfile(_profile: Profile): readonly PointerEntry[] {
  return instructionPointers;
}

export function ownedKeyManifestsForProfile(
  _profile: Profile,
): readonly OwnedKeyManifestEntry[] {
  return ownedKeyManifests;
}

function parseEntryProfiles(
  rawProfiles: unknown,
  manifestName: string,
): readonly Profile[] {
  if (!Array.isArray(rawProfiles)) {
    throw new Error(`Invalid ${manifestName} entry.`);
  }
  const profiles: Profile[] = [];
  for (const item of rawProfiles) {
    const profile = toProfile(item);
    if (profile === null || !validProfiles.has(profile)) {
      throw new Error(`Invalid profile in ${manifestName}.`);
    }
    profiles.push(profile);
  }
  return profiles;
}

const validLinkGroupMap = new Map<string, LinkGroup>(
  linkGroups.map((group) => [group, group]),
);

export function toLinkGroup(value: unknown): LinkGroup | null {
  if (typeof value !== "string") return null;
  return validLinkGroupMap.get(value) ?? null;
}

export function parseLayerCutoverLedgerGroup(
  dirName: string,
): LinkGroup | null {
  for (const group of linkGroups) {
    const prefix = `layer-cutover-${group}-`;
    if (dirName.startsWith(prefix) && dirName.length > prefix.length) {
      return group;
    }
  }
  return null;
}

export function linkGroupsForEntries(
  entries: readonly LinkEntry[],
): readonly LinkGroup[] {
  const present = new Set<LinkGroup>(entries.map((entry) => entry.group));
  return linkGroups.filter((group) => present.has(group));
}

function parseManifestEntry(item: unknown, manifestName: string): SeedEntry {
  if (typeof item !== "object" || item === null) {
    throw new Error(`${manifestName} entry must be an object.`);
  }
  const rawProfiles: unknown = Reflect.get(item, "profiles");
  const destination: unknown = Reflect.get(item, "destination");
  const source: unknown = Reflect.get(item, "source");
  if (typeof destination !== "string" || typeof source !== "string") {
    throw new Error(`Invalid ${manifestName} entry.`);
  }
  return {
    profiles: parseEntryProfiles(rawProfiles, manifestName),
    destination,
    source,
  };
}

function parseLinkEntry(item: unknown): LinkEntry {
  const base = parseManifestEntry(item, "link map");
  const rawGroup: unknown =
    typeof item === "object" && item !== null
      ? Reflect.get(item, "group")
      : undefined;
  const group = toLinkGroup(rawGroup);
  if (group === null) {
    throw new Error(
      `Invalid or missing group in link map for ${base.destination}. Repair: set "group" to one of ${linkGroups.join(", ")} for this row in config/links.json.`,
    );
  }
  return {
    group,
    ...base,
  };
}

export function parseLinkMap(raw: unknown): readonly LinkEntry[] {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Link map must be a JSON object.");
  }
  const links: unknown = Reflect.get(raw, "links");
  if (!Array.isArray(links)) {
    throw new Error("Link map must contain a links array.");
  }
  return links.map((item) => parseLinkEntry(item));
}

export function parseSeedMap(raw: unknown): readonly SeedEntry[] {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Seed map must be a JSON object.");
  }
  const seeds: unknown = Reflect.get(raw, "seeds");
  if (!Array.isArray(seeds)) {
    throw new Error("Seed map must contain a seeds array.");
  }
  return seeds.map((item) => parseManifestEntry(item, "seed map"));
}

export function linksForProfile(
  entries: readonly LinkEntry[],
  profile: Profile,
): readonly LinkEntry[] {
  return entries.filter((entry) => entry.profiles.includes(profile));
}

export function seedsForProfile(
  entries: readonly SeedEntry[],
  profile: Profile,
): readonly SeedEntry[] {
  return entries.filter((entry) => entry.profiles.includes(profile));
}

export function expandHomePath(template: string, home: string): string {
  if (template === "~") return home;
  if (template.startsWith("~/")) return `${home}/${template.slice(2)}`;
  return template;
}

function isRecordObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLedgerRow(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const step: unknown = Reflect.get(value, "step");
  const action: unknown = Reflect.get(value, "action");
  const destination: unknown = Reflect.get(value, "destination");
  const before: unknown = Reflect.get(value, "before");
  const after: unknown = Reflect.get(value, "after");
  const state: unknown = Reflect.get(value, "state");
  return (
    typeof step === "string" &&
    validLedgerSteps.has(step) &&
    typeof action === "string" &&
    validLedgerActions.has(action) &&
    typeof destination === "string" &&
    destination.length > 0 &&
    isRecordObject(before) &&
    isRecordObject(after) &&
    typeof state === "string" &&
    validLedgerStates.has(state)
  );
}

export function isDoneLayerCutoverLedgerContent(text: string): boolean {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isLedgerRow(parsed)) return false;
    if (typeof parsed !== "object" || parsed === null) return false;
    const step: unknown = Reflect.get(parsed, "step");
    const state: unknown = Reflect.get(parsed, "state");
    if (step !== "layer-cutover" || state !== "done") {
      return false;
    }
  }
  return true;
}
