import { lstatSync, readlinkSync } from 'node:fs'
import {
	dirname,
	isAbsolute,
	join,
	posix,
	relative,
	resolve,
	sep,
} from 'node:path'

const SYSTEM_TMP = join(sep, 'tmp')
const PRIVATE_TMP = join(sep, 'private', 'tmp')
const VAR_FOLDERS = join(sep, 'var', 'folders')
const PRIVATE_VAR_FOLDERS = join(sep, 'private', 'var', 'folders')
const DARWIN_USER_TMP_ROOT_PATTERN =
	/^(?:\/private)?\/var\/folders\/[A-Za-z0-9_-]{2}\/[A-Za-z0-9_+-]+\/T$/

function stripTrailingSlashes(pathValue: string): string {
	if (pathValue === sep || pathValue === '/') return pathValue
	return pathValue.replace(/\/+$/, '') || '/'
}

export function canonicalizeMacTempAlias(pathValue: string): string {
	const normalized = stripTrailingSlashes(pathValue)
	if (normalized === PRIVATE_TMP) return SYSTEM_TMP
	if (normalized.startsWith(`${PRIVATE_TMP}/`)) {
		return `${SYSTEM_TMP}${normalized.slice(PRIVATE_TMP.length)}`
	}
	if (normalized === PRIVATE_VAR_FOLDERS) return VAR_FOLDERS
	if (normalized.startsWith(`${PRIVATE_VAR_FOLDERS}/`)) {
		return `${VAR_FOLDERS}${normalized.slice(PRIVATE_VAR_FOLDERS.length)}`
	}
	return normalized
}

const MAX_SYMLINK_HOPS = 40

export function resolvePhysicalLocalPath(
	rawAbsolutePath: string,
	followFinalSymlink: boolean,
): string {
	let current: string = sep
	const pending = rawAbsolutePath.split('/').filter((part) => part.length > 0)
	let hops = 0
	while (pending.length > 0) {
		const part = pending.shift()
		if (!part || part === '.') continue
		if (part === '..') {
			current = dirname(current)
			continue
		}
		const next = current === sep ? `${sep}${part}` : `${current}${sep}${part}`
		if (pending.length > 0 || followFinalSymlink) {
			try {
				if (lstatSync(next).isSymbolicLink() && hops < MAX_SYMLINK_HOPS) {
					hops++
					const linkTarget = readlinkSync(next)
					if (linkTarget.startsWith('/')) {
						current = sep
					}
					const targetParts = linkTarget
						.split('/')
						.filter((seg) => seg.length > 0)
					pending.unshift(...targetParts)
					continue
				}
			} catch {
				current = next
				continue
			}
		}
		current = next
	}
	return stripTrailingSlashes(current)
}

export function resolveExistingRealPath(inputPath: string): string {
	const rawAbsolute = isAbsolute(inputPath)
		? inputPath
		: `${stripTrailingSlashes(process.cwd())}${sep}${inputPath}`
	return resolvePhysicalLocalPath(rawAbsolute, true)
}

export function resolveLocalCanonicalPath(inputPath: string): string {
	return resolveExistingRealPath(inputPath)
}

export function resolveRemoteCanonicalPath(inputPath: string): string {
	return stripTrailingSlashes(posix.resolve(inputPath))
}

export function collectTempRoots(
	env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
	const roots = new Set<string>([
		SYSTEM_TMP,
		PRIVATE_TMP,
		VAR_FOLDERS,
		PRIVATE_VAR_FOLDERS,
	])
	for (const baseRoot of [
		SYSTEM_TMP,
		PRIVATE_TMP,
		VAR_FOLDERS,
		PRIVATE_VAR_FOLDERS,
	]) {
		roots.add(resolveExistingRealPath(baseRoot))
	}
	const envTmp = env.TMPDIR
	if (typeof envTmp === 'string' && envTmp.length > 0 && isAbsolute(envTmp)) {
		roots.add(resolveLocalCanonicalPath(envTmp))
		roots.add(stripTrailingSlashes(resolve(envTmp)))
	}
	return [...roots]
}

function isRelativePathOutside(rel: string): boolean {
	return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

export function isAtOrUnderRoot(targetPath: string, rootDir: string): boolean {
	const rel = relative(rootDir, targetPath)
	return rel === '' || !isRelativePathOutside(rel)
}

function isStrictlyUnderRoot(targetPath: string, rootDir: string): boolean {
	const rel = relative(rootDir, targetPath)
	return rel !== '' && !isRelativePathOutside(rel)
}

export function isSamePathForComparison(
	leftPath: string,
	rightPath: string,
): boolean {
	const left = stripTrailingSlashes(leftPath)
	const right = stripTrailingSlashes(rightPath)
	return (
		left === right ||
		canonicalizeMacTempAlias(left) === canonicalizeMacTempAlias(right)
	)
}

export function isSameOrUnderForComparison(
	targetPath: string,
	rootDir: string,
): boolean {
	return (
		isAtOrUnderRoot(targetPath, rootDir) ||
		isAtOrUnderRoot(
			canonicalizeMacTempAlias(targetPath),
			canonicalizeMacTempAlias(rootDir),
		)
	)
}

function isStrictlyUnderForComparison(
	targetPath: string,
	rootDir: string,
): boolean {
	return (
		isStrictlyUnderRoot(targetPath, rootDir) ||
		isStrictlyUnderRoot(
			canonicalizeMacTempAlias(targetPath),
			canonicalizeMacTempAlias(rootDir),
		)
	)
}

export function isInTempRoot(
	canonicalPath: string,
	roots: readonly string[],
): boolean {
	return roots.some((root) => isSameOrUnderForComparison(canonicalPath, root))
}

export function isAtOrAboveAnyTempRoot(
	canonicalPath: string,
	roots: readonly string[],
): boolean {
	return roots.some((root) => isSameOrUnderForComparison(root, canonicalPath))
}

export function isStrictlyInTempRoot(
	canonicalPath: string,
	roots: readonly string[],
): boolean {
	if (isAtOrAboveAnyTempRoot(canonicalPath, roots)) return false
	return roots.some((root) => isStrictlyUnderForComparison(canonicalPath, root))
}

export function isDirectChildOfTempRoot(
	canonicalPath: string,
	roots: readonly string[],
	isRemote: boolean,
): boolean {
	const parent = stripTrailingSlashes(
		isRemote ? posix.dirname(canonicalPath) : dirname(canonicalPath),
	)
	if (roots.some((root) => isSamePathForComparison(parent, root))) {
		return true
	}
	return isRemote && DARWIN_USER_TMP_ROOT_PATTERN.test(parent)
}
