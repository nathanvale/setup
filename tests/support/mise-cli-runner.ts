import { join } from "node:path";

export const setupRepoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(setupRepoRoot, "src/cli.ts");

function withoutMiseEnv(
  baseEnv: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!key.startsWith("MISE_")) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export function runSetupCliInDir(
  cwd: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
} {
  const spawnEnv: Record<string, string | undefined> = {
    ...withoutMiseEnv(process.env),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...env,
  };
  if (!Object.hasOwn(env, "XDG_DATA_HOME")) {
    delete spawnEnv.XDG_DATA_HOME;
  }
  const child = Bun.spawnSync([process.execPath, "run", cliPath, ...argv], {
    cwd,
    env: spawnEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const stdout = child.stdout.toString();
  const stderr = child.stderr.toString();
  let parsed: unknown = null;
  if (stdout.trim().startsWith("{")) {
    parsed = JSON.parse(stdout);
  }
  return {
    exitCode: child.exitCode,
    stdout,
    stderr,
    parsed,
  };
}
