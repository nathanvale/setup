import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function publishStagedClone<Failure>(params: {
  readonly name: string;
  readonly destination: string;
  readonly fill: (stagingTarget: string) => Promise<Failure | null>;
}): Promise<Failure | null> {
  const parentDir = dirname(params.destination);
  await mkdir(parentDir, { recursive: true });
  const stagingRoot = await mkdtemp(
    join(parentDir, `.${params.name}.setup-clone-`),
  );
  const stagingTarget = join(stagingRoot, "repo");
  try {
    const failure = await params.fill(stagingTarget);
    if (failure === null) await rename(stagingTarget, params.destination);
    return failure;
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}
