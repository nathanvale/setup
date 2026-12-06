import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  makeInstallStubBin,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import {
  makeOwnedKeyFixtureEnv,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const piSkillPathRepair =
  "Edit the entry in ~/.pi/agent/settings.json (or with Pi's /settings)";

function installCleanShellHome(root: string) {
  const fixture = makeOwnedKeyFixtureEnv(root);
  const installed = runSetupCli(
    ["install", "--profile", "shell", "--json"],
    fixture.env,
  );
  expect({
    exitCode: installed.exitCode,
    stderr: installed.stderr,
  }).toEqual({ exitCode: 0, stderr: "" });
  return fixture;
}

function writePiSettings(home: string, content: string): string {
  const settingsPath = join(home, ".pi", "agent", "settings.json");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(settingsPath, content);
  return settingsPath;
}

describe("setup check Pi settings skills[] dotfiles path detection (AC-10)", () => {
  test("controls: absent settings.json, absent skills key, graveyard path, and outside path report clean", () => {
    const root = testFolder("setup-74-ac10-clean-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);

      const absentSettings = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(absentSettings.exitCode).toBe(0);
      expect(absentSettings.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: { ok: true, piSkillPaths: [] },
        },
      });

      writePiSettings(home, JSON.stringify({ theme: "dark" }));
      const absentSkills = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(absentSkills.exitCode).toBe(0);
      expect(absentSkills.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: { ok: true, piSkillPaths: [] },
        },
      });

      mkdirSync(join(home, "code", "dotfiles-graveyard", "skills"), {
        recursive: true,
      });
      mkdirSync(join(home, "code", "skills-elsewhere"), { recursive: true });
      writePiSettings(
        home,
        JSON.stringify({
          skills: [
            "~/code/dotfiles-graveyard/skills",
            join(home, "code", "skills-elsewhere"),
            "../../code/dotfiles-graveyard/skills",
          ],
        }),
      );

      const cleanEntries = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(cleanEntries.exitCode).toBe(0);
      expect(cleanEntries.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            piSkillPaths: [
              {
                entry: "~/code/dotfiles-graveyard/skills",
                resolvedPath: join(
                  home,
                  "code",
                  "dotfiles-graveyard",
                  "skills",
                ),
                status: "in-place",
              },
              {
                entry: join(home, "code", "skills-elsewhere"),
                resolvedPath: join(home, "code", "skills-elsewhere"),
                status: "in-place",
              },
              {
                entry: "../../code/dotfiles-graveyard/skills",
                resolvedPath: join(
                  home,
                  "code",
                  "dotfiles-graveyard",
                  "skills",
                ),
                status: "in-place",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const skillPathClassCases: readonly {
    readonly label: string;
    readonly makeEntry: (home: string) => string;
    readonly expectedInDotfiles: boolean;
  }[] = [
    {
      label: "tilde path inside ~/code/dotfiles/.worktrees",
      makeEntry: () => "~/code/dotfiles/.worktrees/feature/skills/demo",
      expectedInDotfiles: true,
    },
    {
      label: "absolute path inside ~/code/dotfiles/",
      makeEntry: (home) => join(home, "code", "dotfiles", "skills", "demo"),
      expectedInDotfiles: true,
    },
    {
      label: "relative path from ~/.pi/agent resolving into ~/code/dotfiles/",
      makeEntry: () => "../../code/dotfiles/skills/demo",
      expectedInDotfiles: true,
    },
    {
      label: "symlink inside ~/.pi/agent pointing into ~/code/dotfiles/",
      makeEntry: (home) => {
        const target = join(home, "code", "dotfiles", "skills", "demo");
        mkdirSync(target, { recursive: true });
        const linkPath = join(home, ".pi", "agent", "linked-skill");
        symlinkSync(target, linkPath);
        return "./linked-skill";
      },
      expectedInDotfiles: true,
    },
    {
      label: "tilde path inside ~/code/dotfiles-graveyard/",
      makeEntry: () => "~/code/dotfiles-graveyard/skills/demo",
      expectedInDotfiles: false,
    },
    {
      label: "relative path inside ~/.pi/agent/local-skills",
      makeEntry: () => "./local-skills",
      expectedInDotfiles: false,
    },
  ];

  for (const testCase of skillPathClassCases) {
    test(`class property (symlinked HOME): ${testCase.label}`, () => {
      const root = testFolder("setup-74-ac10-class-");
      try {
        const realHome = join(root, "real-home");
        const linkedHome = join(root, "link-home");
        const stateHome = join(root, "state");
        mkdirSync(realHome, { recursive: true });
        mkdirSync(stateHome, { recursive: true });
        symlinkSync(realHome, linkedHome);
        seedPointerTargets(linkedHome);
        seedAppRepoCommands(linkedHome);
        const { binDir } = makeInstallStubBin(root);
        const env = {
          HOME: linkedHome,
          XDG_STATE_HOME: stateHome,
          PATH: `${binDir}:/usr/bin:/bin`,
        };
        const installed = runSetupCli(
          ["install", "--profile", "shell", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);

        const entry = testCase.makeEntry(linkedHome);
        writePiSettings(linkedHome, JSON.stringify({ skills: [entry] }));

        const checked = runWithoutMutation(
          ["check", "--profile", "shell", "--json"],
          realHome,
          stateHome,
          env,
        );
        const expectedOk = !testCase.expectedInDotfiles;
        expect(checked.exitCode).toBe(expectedOk ? 0 : 3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: expectedOk
              ? "SUCCESS_UNCHANGED"
              : "DOMAIN_SETUP_CHECK_PI_SKILL_PATH",
            ...(expectedOk ? {} : { repairAction: piSkillPathRepair }),
            data: {
              ok: expectedOk,
              piSkillPaths: [
                {
                  entry,
                  status: testCase.expectedInDotfiles
                    ? "in-dotfiles"
                    : "in-place",
                },
              ],
            },
          },
        });
        if (!expectedOk) {
          const message = String(
            Reflect.get(Object(checked.parsed), "message"),
          );
          expect(message).toContain(entry);
          expect(message).toContain(piSkillPathRepair);
        }
        const resolvedHome = realpathSync.native(realHome);
        const resultData: unknown = Reflect.get(
          Object(Reflect.get(Object(checked.parsed), "result")),
          "data",
        );
        const paths: unknown = Reflect.get(Object(resultData), "piSkillPaths");
        expect(Array.isArray(paths)).toBe(true);
        if (Array.isArray(paths) && paths.length > 0) {
          const firstResolved: unknown = Reflect.get(
            Object(paths[0]),
            "resolvedPath",
          );
          expect(String(firstResolved)).toStartWith(resolvedHome);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  const malformedCases: readonly {
    readonly label: string;
    readonly content: string;
  }[] = [
    { label: "invalid JSON syntax", content: "{ not valid json" },
    { label: "JSON array root", content: "[]" },
    {
      label: "non-array skills field",
      content: JSON.stringify({ skills: "~/code/dotfiles" }),
    },
    {
      label: "non-string element in skills[]",
      content: JSON.stringify({ skills: [123] }),
    },
  ];

  for (const testCase of malformedCases) {
    test(`fails closed with Repair when ~/.pi/agent/settings.json has ${testCase.label}`, () => {
      const root = testFolder("setup-74-ac10-malformed-");
      try {
        const { home, stateHome, env } = installCleanShellHome(root);
        writePiSettings(home, testCase.content);

        const checked = runWithoutMutation(
          ["check", "--profile", "shell", "--json"],
          home,
          stateHome,
          env,
        );
        expect(checked.exitCode).toBe(3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: "DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE",
            data: {
              ok: false,
              piSkillPaths: [],
            },
          },
        });
        const message = String(Reflect.get(Object(checked.parsed), "message"));
        expect(message).toContain("Repair:");
        expect(message).toContain("settings.json");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("fails closed with Repair when ~/.pi/agent/settings.json is a broken symlink or unreadable file", () => {
    const root = testFolder("setup-74-ac10-unreadable-");
    let unreadablePath: string | null = null;
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      const settingsPath = join(home, ".pi", "agent", "settings.json");
      symlinkSync(join(root, "does-not-exist.json"), settingsPath);

      const brokenLink = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(brokenLink.exitCode).toBe(3);
      expect(brokenLink.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE",
          data: { ok: false, piSkillPaths: [] },
        },
      });
      expect(
        String(Reflect.get(Object(brokenLink.parsed), "message")),
      ).toContain("Repair:");

      rmSync(settingsPath);
      writeFileSync(settingsPath, JSON.stringify({ skills: [] }));
      chmodSync(settingsPath, 0o000);
      unreadablePath = settingsPath;

      const unreadable = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(unreadable.exitCode).toBe(3);
      expect(unreadable.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE",
          data: { ok: false, piSkillPaths: [] },
        },
      });
      expect(
        String(Reflect.get(Object(unreadable.parsed), "message")),
      ).toContain("Repair:");
    } finally {
      if (unreadablePath !== null) {
        chmodSync(unreadablePath, 0o600);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("combined drift: reports both override and Pi skill path repairs when both are present", () => {
    const root = testFolder("setup-74-combined-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      writeFileSync(join(home, ".codex", "AGENTS.override.md"), "# override\n");
      writePiSettings(
        home,
        JSON.stringify({ skills: ["~/code/dotfiles/.worktrees/a/skill"] }),
      );

      const checked = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: { ok: false },
        },
      });
      const message = String(Reflect.get(Object(checked.parsed), "message"));
      expect(message).toContain("Remove or rename the override file");
      expect(message).toContain(piSkillPathRepair);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
