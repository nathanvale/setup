import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  checkCommand,
  checkNarrowCommand,
} from "../bin/git-safety/git-safety.ts";

interface HookRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

type HarnessShape = "claude" | "codex" | "antigravity";

type ProbeExpected =
  | { readonly decision: "allow" }
  | {
      readonly decision: "refuse";
      readonly ruleFragment: string;
      readonly repairFragment: string;
    };

interface ProbeCase {
  readonly label: string;
  readonly command: string;
  readonly expected: ProbeExpected;
}

const HARNESSES: readonly HarnessShape[] = ["claude", "codex", "antigravity"];

function runHook(
  payload: Record<string, unknown>,
  mode: "narrow" | "strict" = "narrow",
): HookRunResult {
  const scriptPath = join(import.meta.dir, "../bin/git-safety/git-safety.ts");
  const proc = Bun.spawnSync([process.execPath, scriptPath], {
    env: {
      ...process.env,
      CLAUDE_GIT_SAFETY_MODE: mode,
    },
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function buildPayload(
  harness: HarnessShape,
  command: string,
  cwd: string,
): Record<string, unknown> {
  if (harness === "claude") {
    return {
      tool_name: "Bash",
      tool_input: { command },
      cwd,
    };
  }
  if (harness === "codex") {
    return {
      session_id: "codex-session",
      turn_id: "turn-1",
      transcript_path: join(cwd, "rollout.jsonl"),
      cwd,
      hook_event_name: "PreToolUse",
      model: "gpt-5",
      permission_mode: "default",
      tool_name: "Bash",
      tool_use_id: "call-1",
      tool_input: { command },
    };
  }
  return {
    toolCall: {
      id: "tc-1",
      name: "run_command",
      args: { CommandLine: command },
    },
    stepIdx: 1,
    conversationId: "conv-1",
    workspacePaths: [cwd],
    cwd,
    hookEventName: "PreToolUse",
  };
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object, got: ${text}`);
  }
  return Object.fromEntries(Object.entries(parsed));
}

function assertHookOutcome(
  harness: HarnessShape,
  result: HookRunResult,
  expected: ProbeExpected,
): void {
  if (expected.decision === "allow") {
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    return;
  }

  const json = parseJsonRecord(result.stdout);
  if (harness === "antigravity") {
    expect(result.exitCode).toBe(0);
    expect(json.decision).toBe("deny");
    const reason = String(json.reason);
    expect(reason).toContain(expected.ruleFragment);
    expect(reason).toContain(expected.repairFragment);
    return;
  }

  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain(expected.ruleFragment);
  expect(result.stderr).toContain(expected.repairFragment);
  const hookOutput = parseJsonRecord(JSON.stringify(json.hookSpecificOutput));
  expect(hookOutput.permissionDecision).toBe("deny");
  const reason = String(hookOutput.permissionDecisionReason);
  expect(reason).toContain(expected.ruleFragment);
  expect(reason).toContain(expected.repairFragment);
}

const DRAFT_REFUSAL: ProbeExpected = {
  decision: "refuse",
  ruleFragment: "review bots skip drafts",
  repairFragment: "gh pr ready",
};

const REBASE_REFUSAL: ProbeExpected = {
  decision: "refuse",
  ruleFragment: "squash or merge commit",
  repairFragment: "gh pr merge --squash",
};

const P6_PROBES: readonly ProbeCase[] = [
  {
    label:
      "probe 1: ghh exec pr merge --squash --admin is allowed (out of scope)",
    command: "ghh exec --account nathanvale -- pr merge 7 --squash --admin",
    expected: { decision: "allow" },
  },
  {
    label:
      "probe 2: shell-function wrapper around ghh exec pr create --draft is refused",
    command:
      'G(){ ghh exec --account x -- "$@"; }; G pr create --draft --title "t"',
    expected: DRAFT_REFUSAL,
  },
  {
    label: "probe 3: gh pr merge 7 --rebase is refused",
    command: "gh pr merge 7 --rebase",
    expected: REBASE_REFUSAL,
  },
  {
    label: "probe 4: gh pr merge 7 --squash --delete-branch is allowed",
    command: "gh pr merge 7 --squash --delete-branch",
    expected: { decision: "allow" },
  },
  {
    label: "probe 5: quoted --title and --body containing flags are allowed",
    command:
      'gh pr create --title "uses -d and --admin in text" --body "x; --draft"',
    expected: { decision: "allow" },
  },
  {
    label: "probe 6: gh pr ready 7 is allowed",
    command: "gh pr ready 7",
    expected: { decision: "allow" },
  },
  {
    label: "probe 7: echo pr merge --admin is allowed",
    command: "echo pr merge --admin",
    expected: { decision: "allow" },
  },
];

const ADDITIONAL_CASES: readonly ProbeCase[] = [
  {
    label: "gh pr create without --draft is allowed",
    command: 'gh pr create --title "feat: ready" --body "ready for review"',
    expected: { decision: "allow" },
  },
  {
    label: "gh pr merge --squash is allowed",
    command: "gh pr merge 12 --squash",
    expected: { decision: "allow" },
  },
  {
    label: "gh pr merge --merge is allowed",
    command: "gh pr merge 12 --merge",
    expected: { decision: "allow" },
  },
  {
    label: "gh pr merge -d (delete-branch) is allowed",
    command: "gh pr merge 12 --squash -d",
    expected: { decision: "allow" },
  },
  {
    label: "gh pr create -d is refused",
    command: 'gh pr create -d --title "t"',
    expected: DRAFT_REFUSAL,
  },
  {
    label: "gh pr create --draft=true is refused",
    command: 'gh pr create --draft=true --title "t"',
    expected: DRAFT_REFUSAL,
  },
  {
    label: "gh pr create --draft=false is allowed",
    command: 'gh pr create --draft=false --title "t"',
    expected: { decision: "allow" },
  },
  {
    label: "gh -R owner/repo pr create --draft (flag before pr) is refused",
    command: 'gh -R owner/repo pr create --draft --title "t"',
    expected: DRAFT_REFUSAL,
  },
  {
    label: "ghh exec pr merge -r is refused",
    command: "ghh exec --account nathanvale -- pr merge 7 -r",
    expected: REBASE_REFUSAL,
  },
  {
    label: "gh pr merge --rebase=true is refused",
    command: "gh pr merge 7 --rebase=true",
    expected: REBASE_REFUSAL,
  },
  {
    label: "gh pr merge --rebase=false is allowed",
    command: "gh pr merge 7 --rebase=false --squash",
    expected: { decision: "allow" },
  },
  {
    label:
      "gh pr create --title --draft treats --draft as title value and allows",
    command: "gh pr create --title --draft",
    expected: { decision: "allow" },
  },
  {
    label:
      "gh pr merge 7 --body --rebase treats --rebase as body value and allows",
    command: "gh pr merge 7 --squash --body --rebase",
    expected: { decision: "allow" },
  },
  {
    label:
      "gh pr create -r reviewer is allowed (short -r is reviewer on create)",
    command: 'gh pr create -r octocat --title "t"',
    expected: { decision: "allow" },
  },
  {
    label: "non-gh shell function wrapping echo is allowed",
    command: 'F(){ echo "$@"; }; F pr create --draft',
    expected: { decision: "allow" },
  },
  {
    label: "echo gh pr create --draft is allowed",
    command: "echo gh pr create --draft",
    expected: { decision: "allow" },
  },
  {
    label: "bash -c wrapping gh pr create --draft is refused",
    command: "bash -c 'gh pr create --draft --title t'",
    expected: DRAFT_REFUSAL,
  },
];

describe("git-safety gh pr policy probes across all three payload shapes", () => {
  const cwd = "/workspace/repo";

  test.each(P6_PROBES)("$label", ({ command, expected }) => {
    for (const harness of HARNESSES) {
      const result = runHook(buildPayload(harness, command, cwd), "narrow");
      assertHookOutcome(harness, result, expected);
    }
  });

  test.each(ADDITIONAL_CASES)("$label", ({ command, expected }) => {
    for (const harness of HARNESSES) {
      const result = runHook(buildPayload(harness, command, cwd), "narrow");
      assertHookOutcome(harness, result, expected);
    }
  });

  test("strict mode also refuses draft pull requests and rebase merges", () => {
    for (const harness of HARNESSES) {
      assertHookOutcome(
        harness,
        runHook(buildPayload(harness, "gh pr create --draft", cwd), "strict"),
        DRAFT_REFUSAL,
      );
      assertHookOutcome(
        harness,
        runHook(buildPayload(harness, "gh pr merge 7 --rebase", cwd), "strict"),
        REBASE_REFUSAL,
      );
      assertHookOutcome(
        harness,
        runHook(buildPayload(harness, "gh pr merge 7 --squash", cwd), "strict"),
        { decision: "allow" },
      );
    }
  });
});

interface EntryForm {
  readonly name: string;
  readonly wrap: (ghArgs: string) => string;
}

interface FlagChoice {
  readonly label: string;
  readonly token: string;
  readonly enablesDraftOnCreate: boolean;
  readonly enablesRebaseOnMerge: boolean;
}

const ENTRY_FORMS: readonly EntryForm[] = [
  { name: "direct gh", wrap: (args) => `gh ${args}` },
  {
    name: "ghh exec",
    wrap: (args) => `ghh exec --account nathanvale -- ${args}`,
  },
  {
    name: "shell function wrapping ghh exec",
    wrap: (args) => `G(){ ghh exec --account x -- "$@"; }; G ${args}`,
  },
  {
    name: "shell function wrapping gh",
    wrap: (args) => `function G { gh "$@"; }; G ${args}`,
  },
];

const PRE_PR_PREFIXES: readonly string[] = ["", "-R owner/repo "];

const FLAG_CHOICES: readonly FlagChoice[] = [
  {
    label: "none",
    token: "",
    enablesDraftOnCreate: false,
    enablesRebaseOnMerge: false,
  },
  {
    label: "--draft",
    token: "--draft",
    enablesDraftOnCreate: true,
    enablesRebaseOnMerge: false,
  },
  {
    label: "-d",
    token: "-d",
    enablesDraftOnCreate: true,
    enablesRebaseOnMerge: false,
  },
  {
    label: "--draft=true",
    token: "--draft=true",
    enablesDraftOnCreate: true,
    enablesRebaseOnMerge: false,
  },
  {
    label: "--draft=false",
    token: "--draft=false",
    enablesDraftOnCreate: false,
    enablesRebaseOnMerge: false,
  },
  {
    label: "--rebase",
    token: "--rebase",
    enablesDraftOnCreate: false,
    enablesRebaseOnMerge: true,
  },
  {
    label: "-r",
    token: "-r",
    enablesDraftOnCreate: false,
    enablesRebaseOnMerge: true,
  },
  {
    label: "--rebase=true",
    token: "--rebase=true",
    enablesDraftOnCreate: false,
    enablesRebaseOnMerge: true,
  },
  {
    label: "--rebase=false",
    token: "--rebase=false",
    enablesDraftOnCreate: false,
    enablesRebaseOnMerge: false,
  },
];

interface PropertyCase {
  readonly command: string;
  readonly entryName: string;
  readonly expectedRuleId: "draft-pull-request" | "rebase-pull-request" | null;
}

function buildPropertyCase(
  entry: EntryForm,
  prefix: string,
  verb: "create" | "merge",
  choice: FlagChoice,
  position: "before-extra" | "after-extra",
): PropertyCase {
  const extra =
    verb === "create"
      ? '--title "feat: test" --body "body text"'
      : "42 --squash";
  const verbArgs =
    choice.token === ""
      ? extra
      : position === "before-extra"
        ? `${choice.token} ${extra}`
        : `${extra} ${choice.token}`;
  const command = entry.wrap(`${prefix}pr ${verb} ${verbArgs}`);
  const expectedRuleId =
    verb === "create" && choice.enablesDraftOnCreate
      ? "draft-pull-request"
      : verb === "merge" && choice.enablesRebaseOnMerge
        ? "rebase-pull-request"
        : null;
  return { command, entryName: entry.name, expectedRuleId };
}

function generatePropertyCases(): PropertyCase[] {
  const verbs: readonly ("create" | "merge")[] = ["create", "merge"];
  const positions: readonly ("before-extra" | "after-extra")[] = [
    "before-extra",
    "after-extra",
  ];
  const cases: PropertyCase[] = [];
  for (const entry of ENTRY_FORMS) {
    for (const prefix of PRE_PR_PREFIXES) {
      for (const verb of verbs) {
        const verbFlags = FLAG_CHOICES.filter(
          (choice) => !(verb === "create" && choice.token === "-r"),
        );
        for (const choice of verbFlags) {
          for (const position of positions) {
            cases.push(
              buildPropertyCase(entry, prefix, verb, choice, position),
            );
          }
        }
      }
    }
  }
  return cases;
}

function assertPropertyCase(item: PropertyCase): void {
  const narrow = checkNarrowCommand(item.command);
  const strict = checkCommand(item.command);
  if (item.expectedRuleId !== null) {
    expect({
      command: item.command,
      entry: item.entryName,
      decision: narrow.decision,
      ruleId: narrow.decision === "refuse" ? narrow.ruleId : null,
    }).toEqual({
      command: item.command,
      entry: item.entryName,
      decision: "refuse",
      ruleId: item.expectedRuleId,
    });
    expect({ command: item.command, blocked: strict.blocked }).toEqual({
      command: item.command,
      blocked: true,
    });
    return;
  }
  expect({
    command: item.command,
    entry: item.entryName,
    decision: narrow.decision,
  }).toEqual({
    command: item.command,
    entry: item.entryName,
    decision: "allow",
  });
  expect({ command: item.command, blocked: strict.blocked }).toEqual({
    command: item.command,
    blocked: false,
  });
}

describe("git-safety gh pr policy property matrix", () => {
  test("refuses iff create carries a draft flag or merge carries a rebase flag across entry forms and flag orders", () => {
    const cases = generatePropertyCases();
    for (const item of cases) {
      assertPropertyCase(item);
    }
    expect(cases.length).toBe(272);
  });
});
