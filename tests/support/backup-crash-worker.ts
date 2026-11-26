import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "agent-cli-kernel";
import { setupCli } from "../../src/commands.ts";

export const backupCrashWorkerPath = join(
  import.meta.dir,
  "backup-crash-worker.ts",
);

async function runCrashWorkerMain(): Promise<void> {
  const crashStage = process.env.BACKUP_CRASH_STAGE;
  const corruptLedgerOnDone = process.env.BACKUP_CORRUPT_LEDGER === "1";
  const home = process.env.HOME ?? "";
  const stateBase = process.env.XDG_STATE_HOME ?? join(home, ".local", "state");
  let crashed = false;

  const { contract, setup } = setupCli({
    repoRoot: join(import.meta.dir, "../.."),
    home,
    stateRoot: join(stateBase, "setup"),
    ...(process.env.XDG_DATA_HOME === undefined
      ? {}
      : { xdgDataHome: process.env.XDG_DATA_HOME }),
    platform: process.platform,
    onBackupProgress: (event) => {
      if (corruptLedgerOnDone && event.stage === "after-done") {
        writeFileSync(join(event.runDir, "ledger.jsonl"), "not-json\n", "utf8");
        return;
      }
      if (crashed || event.stage !== crashStage) return;
      crashed = true;
      process.stderr.write(`CRASHED ${event.stage} ${event.runDir}\n`);
      process.exit(99);
    },
  });

  await runProcess(
    contract,
    setup,
  )(["install", "--profile", "shell", "--backup", "--json"]);
}

if (import.meta.main) {
  await runCrashWorkerMain();
}
