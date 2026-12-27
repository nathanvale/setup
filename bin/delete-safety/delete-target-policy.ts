import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import {
	basename,
	dirname,
	isAbsolute,
	join,
	posix,
	relative,
	resolve,
	sep,
} from 'node:path'
import { gitChildEnvironment } from '../git-safety/git-utils'
import {
	isSamePathForComparison,
	resolveLocalCanonicalPath,
	resolvePhysicalLocalPath,
	resolveRemoteCanonicalPath,
} from './temp-root'

export const DELETE_TARGET_REPAIR_LINE =
	'Repair: Name the exact folder to delete, check it with ls -ld <path>, and delete only a temp folder you made or a folder git ignores.'

export const REMOTE_HOME_PATH = posix.join(
	posix.sep,
	'home',
	'__remote_home__',
)

export type DeleteTargetMode =
	| 'recursive-or-directory'
	| 'recursive-following-links'
	| 'file-only'
	| 'empty-folder-only'

export type DeleteTargetPolicyVerdict =
	| { readonly refused: false }
	| {
			readonly refused: true
			readonly cause: string
			readonly repair: string
	  }

const GIT_CHECK_IGNORE_TIMEOUT_MS = 3_000

const PRIVATE_TOP_LEVEL_ALIASES = new Set(['etc', 'var', 'tmp'])
const MAC_DATA_VOLUME_SEGMENTS = ['System', 'Volumes', 'Data'] as const

function isMacDataVolumePrefix(segments: readonly string[]): boolean {
	return MAC_DATA_VOLUME_SEGMENTS.every(
		(segment, index) => segments[index] === segment,
	)
}

function isTopLevelEquivalent(segments: readonly string[]): boolean {
	if (segments.length === 1) return true
	if (
		segments.length === 2 &&
		segments[0] === 'private' &&
		PRIVATE_TOP_LEVEL_ALIASES.has(segments[1] ?? '')
	) {
		return true
	}
	return (
		(segments.length === 3 || segments.length === 4) &&
		isMacDataVolumePrefix(segments)
	)
}

function entryExists(targetPath: string): boolean {
	try {
		lstatSync(targetPath)
		return true
	} catch {
		return false
	}
}

function isSymlinkEntry(targetPath: string): boolean {
	try {
		return lstatSync(targetPath).isSymbolicLink()
	} catch {
		return false
	}
}

function isExistingNonDirectoryEntry(targetPath: string): boolean {
	try {
		return !lstatSync(targetPath).isDirectory()
	} catch {
		return false
	}
}

function stripTrailingSlashes(pathValue: string): string {
	if (pathValue === sep || pathValue === '/') return pathValue
	return pathValue.replace(/\/+$/, '') || '/'
}

function followsFinalSymlink(rawPath: string): boolean {
	return (
		rawPath === '.' ||
		rawPath === '..' ||
		rawPath.endsWith('/') ||
		rawPath.endsWith('/.') ||
		rawPath.endsWith('/..')
	)
}

export function followsFinalLink(
	rawPath: string,
	deleteMode: DeleteTargetMode,
): boolean {
	return (
		deleteMode === 'recursive-following-links' || followsFinalSymlink(rawPath)
	)
}

export function resolveTargetLexicalPath(
	rawPath: string,
	host: string,
	cwd: string | null,
): string | null {
	if (host !== 'local') return null
	if (isAbsolute(rawPath)) return resolve(rawPath)
	if (cwd === null) return null
	return resolve(cwd, rawPath)
}

export function resolveTargetCanonicalPath(
	rawPath: string,
	host: string,
	cwd: string | null,
	deleteMode: DeleteTargetMode = 'recursive-or-directory',
): string | null {
	if (host !== 'local') {
		if (rawPath.startsWith('/')) return resolveRemoteCanonicalPath(rawPath)
		if (cwd === null) return null
		return resolveRemoteCanonicalPath(posix.resolve(cwd, rawPath))
	}
	if (!isAbsolute(rawPath) && cwd === null) return null
	const rawAbsolute = isAbsolute(rawPath)
		? rawPath
		: `${stripTrailingSlashes(cwd ?? sep)}${sep}${rawPath}`
	return resolvePhysicalLocalPath(
		rawAbsolute,
		followsFinalLink(rawPath, deleteMode),
	)
}

function findEnclosingGitRepoRoot(targetPath: string): string | null {
	let current = dirname(targetPath)
	while (true) {
		if (entryExists(join(current, '.git'))) return current
		const parent = dirname(current)
		if (parent === current) return null
		current = parent
	}
}

function isGitIgnoredInRepo(targetPath: string): boolean {
	const repoRoot = findEnclosingGitRepoRoot(targetPath)
	if (repoRoot === null) return false
	const relPath = relative(repoRoot, targetPath)
	if (
		relPath.length === 0 ||
		relPath === '.git' ||
		relPath.startsWith(`.git${sep}`) ||
		relPath === '..' ||
		relPath.startsWith(`..${sep}`)
	) {
		return false
	}
	const result = Bun.spawnSync(
		['git', '-C', repoRoot, 'check-ignore', '--quiet', '--', relPath],
		{
			env: gitChildEnvironment(process.env),
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
			timeout: GIT_CHECK_IGNORE_TIMEOUT_MS,
			killSignal: 'SIGKILL',
		},
	)
	if (result.exitedDueToTimeout || Boolean(result.signalCode)) return false
	return result.exitCode === 0
}

function collectLocalHomeCandidates(
	env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
	const rawHome =
		typeof env.HOME === 'string' && env.HOME.length > 0 && isAbsolute(env.HOME)
			? env.HOME
			: homedir()
	const normalized = stripTrailingSlashes(resolve(rawHome))
	const canonical = resolveLocalCanonicalPath(rawHome)
	return normalized === canonical ? [canonical] : [canonical, normalized]
}

function checkRemoteHomePath(
	rawWord: string,
	segments: readonly string[],
	host: string,
	canRemoveFolder: boolean,
): DeleteTargetPolicyVerdict {
	const top = segments[0]
	const isUserHome = (top === 'Users' || top === 'home') && segments.length === 2
	if (isUserHome) {
		return {
			refused: true,
			cause: `Refused delete of "${rawWord}" on ${host}: target is a remote home folder.`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}
	if (!canRemoveFolder) return { refused: false }
	const isUserHomeChild =
		(top === 'Users' || top === 'home') && segments.length === 3
	const isRootHomeChild = top === 'root' && segments.length === 2
	if (isUserHomeChild || isRootHomeChild) {
		return {
			refused: true,
			cause: `Refused delete of "${rawWord}" on ${host}: target is directly inside a remote home folder.`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}
	return { refused: false }
}

export function checkDeleteTargetPolicy(params: {
	readonly rawWord: string
	readonly resolvedPath: string
	readonly host: string
	readonly env: Readonly<Record<string, string | undefined>>
	readonly deleteMode?: DeleteTargetMode
	readonly followFinalSymlink?: boolean
}): DeleteTargetPolicyVerdict {
	const { rawWord, resolvedPath, host, env } = params
	const deleteMode = params.deleteMode ?? 'recursive-or-directory'
	const canRemoveFolder =
		deleteMode !== 'file-only' && deleteMode !== 'empty-folder-only'
	const followFinal =
		(params.followFinalSymlink ?? false) ||
		deleteMode === 'recursive-following-links'
	const segments = resolvedPath.split('/').filter(Boolean)

	if (segments.length === 0) {
		return {
			refused: true,
			cause: `Refused delete of "${rawWord}": target is the root folder (/).`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}

	if (isTopLevelEquivalent(segments)) {
		const isRemoteRootHome = host !== 'local' && segments[0] === 'root'
		if (isRemoteRootHome) {
			return {
				refused: true,
				cause: `Refused delete of "${rawWord}" on ${host}: target is the remote home top-level folder (${resolvedPath}).`,
				repair: DELETE_TARGET_REPAIR_LINE,
			}
		}
		const removesTopLevelLink =
			host === 'local' && isSymlinkEntry(resolvedPath)
		if (canRemoveFolder || removesTopLevelLink) {
			return {
				refused: true,
				cause: `Refused delete of "${rawWord}": target is a top-level folder directly inside / (${resolvedPath}).`,
				repair: DELETE_TARGET_REPAIR_LINE,
			}
		}
		return { refused: false }
	}

	if (host !== 'local') {
		return checkRemoteHomePath(rawWord, segments, host, canRemoveFolder)
	}

	const localHomes = collectLocalHomeCandidates(env)
	if (localHomes.some((home) => isSamePathForComparison(resolvedPath, home))) {
		return {
			refused: true,
			cause: `Refused delete of "${rawWord}": target is the home folder (${resolvedPath}).`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}

	if (basename(resolvedPath) === '.git' && entryExists(resolvedPath)) {
		return {
			refused: true,
			cause: `Refused delete of "${rawWord}": target is the .git folder of a git repository (${resolvedPath}).`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}

	if (!isSymlinkEntry(resolvedPath) && entryExists(join(resolvedPath, '.git'))) {
		return {
			refused: true,
			cause: `Refused delete of "${rawWord}": target is the top folder of a git repository (${resolvedPath}).`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}

	const parentDir = dirname(resolvedPath)
	if (localHomes.some((home) => isSamePathForComparison(parentDir, home))) {
		if (!canRemoveFolder) return { refused: false }
		if (!followFinal && isExistingNonDirectoryEntry(resolvedPath)) {
			return { refused: false }
		}
		if (isGitIgnoredInRepo(resolvedPath)) {
			return { refused: false }
		}
		return {
			refused: true,
			cause: `Refused delete of "${rawWord}": target is a folder directly inside the home folder (${resolvedPath}).`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}

	return { refused: false }
}
