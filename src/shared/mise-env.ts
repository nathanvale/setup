import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

type MiseHostDirs = {
  readonly installsDir: string;
  readonly pluginsDir: string;
};

function nonEmptyEnvPath(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveMiseBaseDataDir(params: {
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): string {
  const dataDir = nonEmptyEnvPath(params.env.MISE_DATA_DIR);
  if (dataDir !== null) {
    return dataDir;
  }
  const xdgDataHome =
    nonEmptyEnvPath(params.xdgDataHome) ??
    nonEmptyEnvPath(params.env.XDG_DATA_HOME);
  if (xdgDataHome !== null && isAbsolute(xdgDataHome)) {
    return join(xdgDataHome, "mise");
  }
  return join(params.home, ".local", "share", "mise");
}

export function resolveMiseHostDirs(params: {
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): MiseHostDirs {
  const env = params.env ?? process.env;
  const baseDataDir = resolveMiseBaseDataDir({
    home: params.home,
    ...(params.xdgDataHome === undefined
      ? {}
      : { xdgDataHome: params.xdgDataHome }),
    env,
  });
  return {
    installsDir:
      nonEmptyEnvPath(env.MISE_INSTALLS_DIR) ?? join(baseDataDir, "installs"),
    pluginsDir:
      nonEmptyEnvPath(env.MISE_PLUGINS_DIR) ?? join(baseDataDir, "plugins"),
  };
}

export async function withMiseScratchEnv<T>(
  options: {
    readonly prefix: string;
    readonly installsDir: string;
    readonly pluginsDir: string;
  },
  run: (scratchEnv: Readonly<Record<string, string>>) => Promise<T>,
): Promise<T> {
  const miseScratch = mkdtempSync(join(tmpdir(), options.prefix));
  const miseStateDir = join(miseScratch, "state");
  const miseCacheDir = join(miseScratch, "cache");
  const miseDataDir = join(miseScratch, "data");
  const miseShimsDir = join(miseScratch, "shims");
  mkdirSync(miseStateDir, { recursive: true });
  mkdirSync(miseCacheDir, { recursive: true });
  mkdirSync(miseDataDir, { recursive: true });
  mkdirSync(miseShimsDir, { recursive: true });
  try {
    return await run({
      MISE_STATE_DIR: miseStateDir,
      MISE_CACHE_DIR: miseCacheDir,
      MISE_DATA_DIR: miseDataDir,
      MISE_SHIMS_DIR: miseShimsDir,
      MISE_INSTALLS_DIR: options.installsDir,
      MISE_PLUGINS_DIR: options.pluginsDir,
    });
  } finally {
    rmSync(miseScratch, { recursive: true, force: true });
  }
}
