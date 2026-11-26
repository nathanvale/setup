import { lstatSync, readFileSync, statSync } from "node:fs";
import { isMissingError, resolvePathSafely } from "../shared/filesystem.ts";
import { isSecretPath } from "./rules.ts";

export const skippedLinkWalkDirs = new Set([
  "projects",
  "cache",
  "node_modules",
  "brain",
  "conversations",
  "sessions",
  "file-history",
  "shell-snapshots",
  "todos",
]);

export const deepLinkRoots = [
  ".config",
  ".claude",
  ".codex",
  ".gemini",
  ".pi",
  ".agents",
  ".local/bin",
  "Library/LaunchAgents",
  "Library/Application Support/Code/User",
  "plugins",
] as const;

export const shellStartupFiles = [
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".config/zsh/server.zsh",
] as const;

export const harnessTextFiles = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/hooks.json",
  ".claude/CLAUDE.md",
  ".claude/plugins/known_marketplaces.json",
  ".claude/plugins/installed_plugins.json",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".codex/AGENTS.md",
  ".gemini/settings.json",
  ".gemini/AGENTS.md",
  ".gemini/config/hooks.json",
  ".gemini/config/config.json",
  ".gemini/config/mcp_config.json",
  ".pi/agent/AGENTS.md",
  ".pi/agent/settings.json",
  ".agents/.skill-lock.json",
  "Library/Application Support/Code/User/settings.json",
  "Library/Application Support/Code/User/mcp.json",
  "Library/Application Support/Code/User/tasks.json",
  "Library/Application Support/Code/User/keybindings.json",
] as const;

export const recursiveTextDirs = [
  ".claude/hooks",
  ".codex/hooks",
  ".gemini/config/hooks",
] as const;

export const flatTextDirs = [".claude/rules", ".claude/agents"] as const;

export type FileReadResult =
  | {
      readonly status: "loaded";
      readonly realPath: string;
      readonly content: string;
    }
  | { readonly status: "absent" }
  | { readonly status: "secret" }
  | { readonly status: "unreadable" };

export function lstatOrNull(pathValue: string) {
  try {
    return lstatSync(pathValue);
  } catch {
    return null;
  }
}

export function statOrNull(pathValue: string) {
  try {
    return statSync(pathValue);
  } catch {
    return null;
  }
}

export function isSecretOrUnresolvedPath(pathValue: string): boolean {
  if (isSecretPath(pathValue)) return true;
  const resolved = resolvePathSafely(pathValue);
  return resolved === null || isSecretPath(resolved);
}

function readResolvedRegularFile(realPath: string): FileReadResult {
  let realStat: ReturnType<typeof lstatSync>;
  try {
    realStat = lstatSync(realPath);
  } catch (error) {
    return isMissingError(error)
      ? { status: "absent" }
      : { status: "unreadable" };
  }
  if (!realStat.isFile()) return { status: "absent" };
  try {
    return {
      status: "loaded",
      realPath,
      content: readFileSync(realPath, "utf8"),
    };
  } catch (error) {
    return isMissingError(error)
      ? { status: "absent" }
      : { status: "unreadable" };
  }
}

export function readSecretCheckedFile(
  pathValue: string,
  inspectLink?: (pathValue: string) => void,
): FileReadResult {
  if (isSecretPath(pathValue)) return { status: "secret" };
  try {
    lstatSync(pathValue);
  } catch (error) {
    return isMissingError(error)
      ? { status: "absent" }
      : { status: "unreadable" };
  }
  const realPath = resolvePathSafely(pathValue);
  if (realPath !== null && isSecretPath(realPath)) return { status: "secret" };
  if (inspectLink !== undefined) inspectLink(pathValue);
  if (realPath === null) return { status: "secret" };
  return readResolvedRegularFile(realPath);
}
