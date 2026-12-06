import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  makeOwnedKeyFixtureEnv,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const dotfilesRepair =
  "Edit the entry in ~/.pi/agent/settings.json (or with Pi's /settings)";

const unresolvableRepair =
  "Fix or remove the entry in ~/.pi/agent/settings.json, then run setup check again.";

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

function writePiSettings(home: string, skills: readonly string[]): void {
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills }));
}

function createSymlinkLoop(dir: string): {
  readonly linkA: string;
  readonly linkB: string;
} {
  mkdirSync(dir, { recursive: true });
  const linkA = join(dir, "a");
  const linkB = join(dir, "b");
  symlinkSync(linkB, linkA);
  symlinkSync(linkA, linkB);
  return { linkA, linkB };
}

describe("setup check unresolvable Pi skill paths", () => {
  const loopCases: readonly {
    readonly label: string;
    readonly makeLoopEntry: (home: string) => string;
  }[] = [
    {
      label: "symlink loop outside dotfiles",
      makeLoopEntry: (home) => {
        createSymlinkLoop(join(home, "loop"));
        return "~/loop/a";
      },
    },
    {
      label: "symlink loop inside dotfiles",
      makeLoopEntry: (home) => {
        createSymlinkLoop(join(home, "code", "dotfiles", "skills", "loop"));
        return "~/code/dotfiles/skills/loop/a";
      },
    },
  ];

  for (const testCase of loopCases) {
    test(`reports ${testCase.label} as unresolvable and never as inside dotfiles`, () => {
      const root = testFolder("setup-74-pi-loop-");
      try {
        const { home, stateHome, env } = installCleanShellHome(root);
        const entry = testCase.makeLoopEntry(home);
        writePiSettings(home, [entry]);

        const checked = runWithoutMutation(
          ["check", "--profile", "shell", "--json"],
          home,
          stateHome,
          env,
        );
        expect(checked.exitCode).toBe(3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: "DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE",
            repairAction: unresolvableRepair,
            data: {
              ok: false,
              piSkillPaths: [
                {
                  entry,
                  resolvedPath: null,
                  status: "unresolvable",
                  reason: "symlink loop",
                },
              ],
            },
          },
        });
        const message = String(Reflect.get(Object(checked.parsed), "message"));
        expect(message).toContain(entry);
        expect(message).toContain("symlink loop");
        expect(message).toContain(unresolvableRepair);
        expect(message.toLowerCase()).not.toContain("inside dotfiles");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("reports permission-denied Pi skill path as unresolvable and never as inside dotfiles", () => {
    const root = testFolder("setup-74-pi-eacces-");
    const lockedDir = join(root, "locked-skills");
    let locked = false;
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      mkdirSync(lockedDir, { recursive: true });
      chmodSync(lockedDir, 0o000);
      locked = true;

      const entry = join(lockedDir, "demo");
      writePiSettings(home, [entry]);

      const checked = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE",
          repairAction: unresolvableRepair,
          data: {
            ok: false,
            piSkillPaths: [
              {
                entry,
                resolvedPath: null,
                status: "unresolvable",
                reason: "permission denied",
              },
            ],
          },
        },
      });
      const message = String(Reflect.get(Object(checked.parsed), "message"));
      expect(message).toContain(entry);
      expect(message).toContain("permission denied");
      expect(message).toContain(unresolvableRepair);
      expect(message.toLowerCase()).not.toContain("inside dotfiles");
    } finally {
      if (locked) {
        chmodSync(lockedDir, 0o700);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("control: missing skill paths still resolve normally outside and inside dotfiles", () => {
    const root = testFolder("setup-74-pi-missing-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      writePiSettings(home, ["~/code/missing-skills/demo"]);

      const clean = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(clean.exitCode).toBe(0);
      expect(clean.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            piSkillPaths: [
              {
                entry: "~/code/missing-skills/demo",
                resolvedPath: join(home, "code", "missing-skills", "demo"),
                status: "in-place",
              },
            ],
          },
        },
      });

      writePiSettings(home, ["~/code/dotfiles/missing-skills/demo"]);
      const drifted = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(drifted.exitCode).toBe(3);
      expect(drifted.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_PI_SKILL_PATH",
          repairAction: dotfilesRepair,
          data: {
            ok: false,
            piSkillPaths: [
              {
                entry: "~/code/dotfiles/missing-skills/demo",
                resolvedPath: join(
                  home,
                  "code",
                  "dotfiles",
                  "missing-skills",
                  "demo",
                ),
                status: "in-dotfiles",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("combined: reports dotfiles and unresolvable Pi skill paths separately with both repairs", () => {
    const root = testFolder("setup-74-pi-combined-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      createSymlinkLoop(join(home, "loop"));
      const dotfilesEntry = "~/code/dotfiles/skills/demo";
      const loopEntry = "~/loop/a";
      writePiSettings(home, [dotfilesEntry, loopEntry]);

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
          data: {
            ok: false,
            piSkillPaths: [
              {
                entry: dotfilesEntry,
                status: "in-dotfiles",
              },
              {
                entry: loopEntry,
                resolvedPath: null,
                status: "unresolvable",
                reason: "symlink loop",
              },
            ],
          },
        },
      });
      const message = String(Reflect.get(Object(checked.parsed), "message"));
      expect(message).toContain(dotfilesEntry);
      expect(message).toContain(dotfilesRepair);
      expect(message).toContain(loopEntry);
      expect(message).toContain("symlink loop");
      expect(message).toContain(unresolvableRepair);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
