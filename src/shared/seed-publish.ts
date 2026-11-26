import { constants as fsConstants, lstatSync, type Stats } from "node:fs";
import {
  chmod,
  type FileHandle,
  link,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { findLinkedPathInHome } from "./pointers.ts";

export type SeedBeforePublishEvent = {
  readonly destination: string;
  readonly stagingPath: string;
};

export type SeedBeforePublishHook = (
  event: SeedBeforePublishEvent,
) => void | Promise<void>;

export type SeedPublishOutcome = "published" | "exists";

const stagingPrefix = ".setup-seed-stage-";
const stagedPayloadName = "payload";
const missingParentDirMode = 0o700;

function errorCodeOf(error: unknown): unknown {
  return Reflect.get(Object(error), "code");
}

function lstatOrNull(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function ancestorSegmentsUnderHome(
  destination: string,
  home: string,
): readonly string[] {
  const rel = relative(home, dirname(destination));
  if (rel === "" || rel === "." || rel.startsWith("..")) return [];
  return rel.split(sep).filter((segment) => segment.length > 0);
}

async function ensureRealDirectorySegment(current: string): Promise<void> {
  const existing = lstatOrNull(current);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refused to copy seed through link: ${current}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(
        `Refused to copy seed because ancestor is not a directory: ${current}`,
      );
    }
    return;
  }
  try {
    await mkdir(current, { mode: missingParentDirMode });
  } catch (error) {
    if (errorCodeOf(error) !== "EEXIST") throw error;
    const after = lstatOrNull(current);
    if (after === null || after.isSymbolicLink() || !after.isDirectory()) {
      throw new Error(
        `Refused to copy seed because ancestor changed during creation: ${current}`,
        { cause: error },
      );
    }
    return;
  }
  await chmod(current, missingParentDirMode);
}

async function ensureRealAncestorDirectories(
  destination: string,
  home: string,
): Promise<void> {
  let current = home;
  for (const segment of ancestorSegmentsUnderHome(destination, home)) {
    current = join(current, segment);
    await ensureRealDirectorySegment(current);
  }
}

function isSameRealParent(
  destination: string,
  home: string,
  expectedDev: number,
  expectedIno: number,
): boolean {
  const parentDir = dirname(destination);
  if (findLinkedPathInHome(parentDir, home) !== null) return false;
  let current = home;
  for (const segment of ancestorSegmentsUnderHome(destination, home)) {
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      return false;
    }
  }
  const parentStat = lstatOrNull(parentDir);
  if (
    parentStat === null ||
    parentStat.isSymbolicLink() ||
    !parentStat.isDirectory()
  ) {
    return false;
  }
  return parentStat.dev === expectedDev && parentStat.ino === expectedIno;
}

function assertRealParentUnchanged(
  destination: string,
  home: string,
  expectedDev: number,
  expectedIno: number,
): void {
  const linkedPath = findLinkedPathInHome(destination, home);
  if (linkedPath !== null) {
    throw new Error(`Refused to copy seed through link: ${linkedPath}`);
  }
  if (!isSameRealParent(destination, home, expectedDev, expectedIno)) {
    throw new Error(
      `Refused to publish seed because parent directory changed: ${dirname(destination)}`,
    );
  }
}

async function openDirectoryNoFollow(dirPath: string): Promise<FileHandle> {
  return open(
    dirPath,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
}

async function closeHandleIfOpen(handle: FileHandle | null): Promise<void> {
  if (handle === null) return;
  try {
    await handle.close();
  } catch {
    return;
  }
}

function handleExistingDestination(
  destination: string,
  home: string,
  error?: unknown,
): SeedPublishOutcome {
  const linkedPath = findLinkedPathInHome(destination, home);
  if (linkedPath !== null) {
    throw new Error(
      `Refused to copy seed through link: ${linkedPath}`,
      error === undefined ? undefined : { cause: error },
    );
  }
  return "exists";
}

async function publishStagedFile(
  stagedPayload: string,
  destination: string,
  home: string,
): Promise<SeedPublishOutcome> {
  try {
    await link(stagedPayload, destination);
    return "published";
  } catch (error) {
    if (errorCodeOf(error) === "EEXIST") {
      return handleExistingDestination(destination, home, error);
    }
    throw error;
  }
}

async function publishStagedDirectory(params: {
  readonly stagedPayload: string;
  readonly destination: string;
  readonly home: string;
}): Promise<SeedPublishOutcome> {
  if (lstatOrNull(params.destination) !== null) {
    return handleExistingDestination(params.destination, params.home);
  }
  try {
    await rename(params.stagedPayload, params.destination);
    return "published";
  } catch (error) {
    const code = errorCodeOf(error);
    if (
      (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") &&
      lstatOrNull(params.destination) !== null
    ) {
      return handleExistingDestination(params.destination, params.home, error);
    }
    throw error;
  }
}

export async function stageAndPublishSeed(params: {
  readonly destination: string;
  readonly home: string;
  readonly stagePayload: (stagedPayloadPath: string) => Promise<void>;
  readonly onBeforePublish?: SeedBeforePublishHook;
}): Promise<SeedPublishOutcome> {
  await ensureRealAncestorDirectories(params.destination, params.home);
  const parentDir = dirname(params.destination);
  const parentHandle = await openDirectoryNoFollow(parentDir);
  let stagingDir: string | null = null;
  let parentStat: Stats | null = null;

  try {
    parentStat = await parentHandle.stat();
    assertRealParentUnchanged(
      params.destination,
      params.home,
      parentStat.dev,
      parentStat.ino,
    );
    stagingDir = await mkdtemp(join(parentDir, stagingPrefix));
    const stagedPayload = join(stagingDir, stagedPayloadName);
    await params.stagePayload(stagedPayload);
    const stagedStat = lstatSync(stagedPayload);
    if (params.onBeforePublish !== undefined) {
      await params.onBeforePublish({
        destination: params.destination,
        stagingPath: stagingDir,
      });
    }
    assertRealParentUnchanged(
      params.destination,
      params.home,
      parentStat.dev,
      parentStat.ino,
    );
    if (stagedStat.isDirectory()) {
      return await publishStagedDirectory({
        stagedPayload,
        destination: params.destination,
        home: params.home,
      });
    }
    return await publishStagedFile(
      stagedPayload,
      params.destination,
      params.home,
    );
  } finally {
    await closeHandleIfOpen(parentHandle);
    if (
      stagingDir !== null &&
      parentStat !== null &&
      isSameRealParent(
        params.destination,
        params.home,
        parentStat.dev,
        parentStat.ino,
      )
    ) {
      await rm(stagingDir, { recursive: true, force: true });
    }
  }
}
