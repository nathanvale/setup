import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { runSetupCli, seedResultsOf } from "./support/install-fixture.ts";
import { makeOwnedKeyFixtureEnv } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(60_000);

const repoRoot = join(import.meta.dir, "..");
const slotMapSourceRel = "config/hyperflow/workspaces.json";
const slotMapSource = join(repoRoot, slotMapSourceRel);
const editedSlotMap = '{"workspaces":{"1":{"apps":["Edited"]}}}\n';
const carriedSlotKeys = [
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "C",
  "F",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "S",
  "D",
  "P",
  "M",
  "E",
  "G",
  "CC",
  "7",
];

const slotMapStates = ["absent", "identical", "edited"] as const;
type SlotMapState = (typeof slotMapStates)[number];

const profiles = ["shell", "desktop", "server"] as const;
type Profile = (typeof profiles)[number];

type ExpectedSlotMapOutcome = "created" | "present" | "unlisted";

type SlotMapCase = {
  readonly state: SlotMapState;
  readonly profile: Profile;
  readonly outcome: ExpectedSlotMapOutcome;
};

function expectedOutcomeFor(
  state: SlotMapState,
  profile: Profile,
): ExpectedSlotMapOutcome {
  if (profile === "shell") return "unlisted";
  return state === "absent" ? "created" : "present";
}

const slotMapCases: readonly SlotMapCase[] = slotMapStates.flatMap((state) =>
  profiles.map((profile) => ({
    state,
    profile,
    outcome: expectedOutcomeFor(state, profile),
  })),
);

function slotMapDestination(home: string): string {
  return join(home, ".config", "hyperflow", "workspaces.json");
}

function arrangeSlotMap(destination: string, state: SlotMapState): void {
  if (state === "absent") return;
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(
    destination,
    state === "identical" ? readFileSync(slotMapSource) : editedSlotMap,
  );
}

function expectedBytesAfterInstall(state: SlotMapState, profile: Profile) {
  if (state === "edited") return Buffer.from(editedSlotMap);
  if (state === "absent" && profile === "shell") return null;
  return readFileSync(slotMapSource);
}

describe("HyperFlow slot map seed", () => {
  test("the carried slot map holds exactly the 21 live slot keys", () => {
    const carried: unknown = JSON.parse(readFileSync(slotMapSource, "utf8"));
    const workspaces: unknown = Reflect.get(Object(carried), "workspaces");
    const slots =
      typeof workspaces === "object" && workspaces !== null
        ? Object.keys(workspaces)
        : [];
    expect(slots.toSorted()).toEqual(carriedSlotKeys.toSorted());
  });

  test.each(slotMapCases)(
    "install --profile $profile with a $state slot map lists it as $outcome and leaves the expected bytes",
    ({ state, profile, outcome }) => {
      const root = testFolder(`seeds-hyperflow-${state}-${profile}-`);
      try {
        const { home, env } = makeOwnedKeyFixtureEnv(root);
        const destination = slotMapDestination(home);
        arrangeSlotMap(destination, state);

        const installed = runSetupCli(
          ["install", "--profile", profile, "--json"],
          env,
        );
        expect({
          exitCode: installed.exitCode,
          stderr: installed.stderr,
        }).toEqual({ exitCode: 0, stderr: "" });

        const seeds = seedResultsOf(installed.parsed);
        expect(seeds).toContainEqual(
          expect.objectContaining({ source: "config/qmd/index.yml" }),
        );
        const slotMapResults = seeds.filter(
          (seed) => Reflect.get(Object(seed), "source") === slotMapSourceRel,
        );
        expect(slotMapResults).toEqual(
          outcome === "unlisted"
            ? []
            : [
                {
                  destination,
                  source: slotMapSourceRel,
                  status: outcome,
                  changed: outcome === "created",
                },
              ],
        );

        const expectedBytes = expectedBytesAfterInstall(state, profile);
        if (expectedBytes === null) {
          expect(existsSync(destination)).toBe(false);
          return;
        }
        expect(lstatSync(destination).isSymbolicLink()).toBe(false);
        expect(readFileSync(destination).equals(expectedBytes)).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.each(["desktop", "server"] as const)(
    "install --profile %s seeds the carried slot map, then a second run after an edit leaves the edited file unchanged",
    (profile) => {
      const root = testFolder(`seeds-hyperflow-rerun-${profile}-`);
      try {
        const { home, env } = makeOwnedKeyFixtureEnv(root);
        const destination = slotMapDestination(home);

        const first = runSetupCli(
          ["install", "--profile", profile, "--json"],
          env,
        );
        expect(first.exitCode).toBe(0);
        expect(
          readFileSync(destination).equals(readFileSync(slotMapSource)),
        ).toBe(true);

        writeFileSync(destination, editedSlotMap);
        const second = runSetupCli(
          ["install", "--profile", profile, "--json"],
          env,
        );
        expect(second.exitCode).toBe(0);
        expect(seedResultsOf(second.parsed)).toContainEqual({
          destination,
          source: slotMapSourceRel,
          status: "present",
          changed: false,
        });
        expect(readFileSync(destination, "utf8")).toBe(editedSlotMap);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
