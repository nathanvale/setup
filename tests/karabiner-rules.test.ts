import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const karabinerPath = join(repoRoot, "config", "karabiner", "karabiner.json");
const restoredRulesAtSetupMainPath = join(
  import.meta.dir,
  "support",
  "karabiner-restored-rules.json",
);

const restoredDescriptions = [
  "SuperWhisper Daily Note: Right Shift + Option + Space",
  "SuperWhisper Agent Prompt: Right Shift + Option + A",
  "Stream Deck Pedal F13 -> Right Option for Superwhisper Push-to-Talk",
];

const expectedDescriptions = [
  "Control + H/J/K/L to arrows (not in Ghostty)",
  "Disable Command+M accidental window minimization",
  ...restoredDescriptions,
];

type Rule = {
  readonly description: unknown;
  readonly enabled: unknown;
  readonly manipulators: unknown;
};

function ruleOf(value: unknown): Rule {
  return {
    description: Reflect.get(Object(value), "description"),
    enabled: Reflect.get(Object(value), "enabled"),
    manipulators: Reflect.get(Object(value), "manipulators"),
  };
}

function rulesOf(json: unknown): Rule[] {
  const profiles: unknown = Reflect.get(Object(json), "profiles");
  if (!Array.isArray(profiles)) return [];
  return profiles.flatMap((profile: unknown) => {
    const complex: unknown = Reflect.get(
      Object(profile),
      "complex_modifications",
    );
    const rules: unknown = Reflect.get(Object(complex), "rules");
    return Array.isArray(rules) ? rules.map(ruleOf) : [];
  });
}

function carriedRules(): Rule[] {
  return rulesOf(JSON.parse(readFileSync(karabinerPath, "utf8")));
}

function restoredRulesAtSetupMain(): Rule[] {
  const parsed: unknown = JSON.parse(
    readFileSync(restoredRulesAtSetupMainPath, "utf8"),
  );
  return Array.isArray(parsed) ? parsed.map(ruleOf) : [];
}

describe("Karabiner rules", () => {
  test("karabiner.json holds exactly the two dotfiles rules and the three restored rules", () => {
    expect(carriedRules().map((rule) => rule.description)).toEqual(
      expectedDescriptions,
    );
  });

  test("the restored rules fixture holds the three rules copied from setup main 2ef5025", () => {
    expect(restoredRulesAtSetupMain().map((rule) => rule.description)).toEqual(
      restoredDescriptions,
    );
  });

  test.each(restoredDescriptions)(
    "%s keeps byte-identical manipulators from setup main 2ef5025",
    (description) => {
      const atSetupMain = restoredRulesAtSetupMain().find(
        (rule) => rule.description === description,
      );
      const carried = carriedRules().find(
        (rule) => rule.description === description,
      );
      expect(atSetupMain).toBeDefined();
      expect(carried).toBeDefined();
      expect(JSON.stringify(carried?.manipulators)).toBe(
        JSON.stringify(atSetupMain?.manipulators),
      );
    },
  );

  test.each(restoredDescriptions)(
    "%s is switched on with an explicit enabled true",
    (description) => {
      const carried = carriedRules().find(
        (rule) => rule.description === description,
      );
      expect(carried).toBeDefined();
      expect(carried?.enabled).toBe(true);
    },
  );
});
