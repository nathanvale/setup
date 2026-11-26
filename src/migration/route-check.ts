import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandHomePath } from "../install/rules.ts";
import { resolvePathSafely } from "../shared/filesystem.ts";
import {
  extractBacktickedHomeRoutes,
  isPathInsideRoots,
  isSecretPath,
  oldCheckoutRelativeDirs,
  type RouteIssue,
} from "./rules.ts";

export function computeOldCheckoutRoots(home: string): readonly string[] {
  const realHome = resolvePathSafely(home) ?? resolve(home);
  const roots = new Set<string>();
  for (const rel of oldCheckoutRelativeDirs) {
    const rawRoot = resolve(home, rel);
    roots.add(rawRoot);
    roots.add(resolve(realHome, rel));
    const resolvedRoot = resolvePathSafely(rawRoot);
    if (resolvedRoot !== null) roots.add(resolvedRoot);
  }
  return [...roots];
}

function expandRouteTarget(route: string, home: string): string {
  const slashIndex = route.indexOf("/");
  if (slashIndex < 0) return home;
  return join(home, route.slice(slashIndex + 1));
}

function isOldCheckoutRouteText(route: string): boolean {
  const slashIndex = route.indexOf("/");
  if (slashIndex < 0) return false;
  const suffix = route.slice(slashIndex + 1);
  return oldCheckoutRelativeDirs.some(
    (rel) => suffix === rel || suffix.startsWith(`${rel}/`),
  );
}

function readRouteFileContent(resolvedFile: string): string | null {
  try {
    return readFileSync(resolvedFile, "utf8");
  } catch {
    return null;
  }
}

function checkRouteEntry(
  filePath: string,
  route: string,
  line: number,
  home: string,
  oldRoots: readonly string[],
): RouteIssue | null {
  const targetPath = expandRouteTarget(route, home);
  const resolvedTarget = resolvePathSafely(targetPath);
  if (
    isOldCheckoutRouteText(route) ||
    (resolvedTarget !== null && isPathInsideRoots(resolvedTarget, oldRoots))
  ) {
    return { kind: "route-old-checkout", file: filePath, route, line };
  }
  if (resolvedTarget === null || !existsSync(resolvedTarget)) {
    return { kind: "route-unresolved", file: filePath, route, line };
  }
  return null;
}

function checkSingleRouteFile(
  template: string,
  home: string,
  oldRoots: readonly string[],
  requireExisting: boolean,
  issues: RouteIssue[],
): void {
  const filePath = expandHomePath(template, home);
  if (isSecretPath(filePath)) return;
  const resolvedFile = resolvePathSafely(filePath);
  if (resolvedFile === null || isSecretPath(resolvedFile)) return;

  const content = existsSync(resolvedFile)
    ? readRouteFileContent(resolvedFile)
    : null;
  if (content === null) {
    if (requireExisting) {
      issues.push({
        kind: "route-unresolved",
        file: filePath,
        route: template,
        line: 1,
      });
    }
    return;
  }

  for (const { route, line } of extractBacktickedHomeRoutes(content)) {
    const issue = checkRouteEntry(filePath, route, line, home, oldRoots);
    if (issue !== null) issues.push(issue);
  }
}

export type RouteCheckOptions = {
  readonly requireExisting?: boolean;
};

export function checkRouteFiles(
  fileTemplates: readonly string[],
  home: string,
  options: RouteCheckOptions = {},
): readonly RouteIssue[] {
  const oldRoots = computeOldCheckoutRoots(home);
  const requireExisting = options.requireExisting === true;
  const issues: RouteIssue[] = [];
  for (const template of fileTemplates) {
    checkSingleRouteFile(template, home, oldRoots, requireExisting, issues);
  }
  return issues;
}
