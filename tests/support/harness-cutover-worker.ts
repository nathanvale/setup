import { join } from "node:path";
import { runProcess } from "agent-cli-kernel";
import { setupCli } from "../../src/commands.ts";

export const harnessCutoverWorkerPath = join(
  import.meta.dir,
  "harness-cutover-worker.ts",
);

if (import.meta.main) {
  const mode = process.argv[2] ?? "";
  const subcommand = process.argv[3] ?? "plan";
  const home = process.env.HOME ?? "";
  const stateHome = process.env.XDG_STATE_HOME ?? join(home, ".local", "state");
  const repoRoot = join(import.meta.dir, "../..");

  if (mode === "cross-device") {
    const { contract, setup } = setupCli({
      repoRoot,
      home,
      stateRoot: join(stateHome, "setup"),
      platform: process.platform,
      getMigrationDeviceId: (targetPath) =>
        targetPath.startsWith(stateHome) ? 1n : 2n,
    });
    await runProcess(
      contract,
      setup,
    )(["migration", subcommand, "harness-cutover", "--json"]);
  } else if (mode.startsWith("crash-revert:")) {
    const targetStep = mode.slice("crash-revert:".length);
    const { contract, setup } = setupCli({
      repoRoot,
      home,
      stateRoot: join(stateHome, "setup"),
      platform: process.platform,
      onHarnessRevertStep: (event) => {
        if (`${event.priorKind}:${event.step}` === targetStep) {
          process.exit(99);
        }
      },
    });
    await runProcess(
      contract,
      setup,
    )(["migration", "revert", "harness-cutover", "--json"]);
  }
}
