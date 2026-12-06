import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

const SYSTEM_TMP = join(sep, 'tmp')
const PRIVATE_TMP = join(sep, 'private', 'tmp')
const VAR_FOLDERS = join(sep, 'var', 'folders')
const PRIVATE_VAR_FOLDERS = join(sep, 'private', 'var', 'folders')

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

export function resolveExistingRealPath(inputPath: string): string {
	const absolute = resolve(inputPath)
	const tail: string[] = []
	let current = absolute
	while (!existsSync(current)) {
		const parent = dirname(current)
		if (parent === current) break
		tail.unshift(current.slice(parent === sep ? 1 : parent.length + 1))
		current = parent
	}
	let resolvedBase = current
	try {
		if (existsSync(current)) {
			resolvedBase = realpathSync(current)
		}
	} catch {
		resolvedBase = current
	}
	return tail.length > 0 ? resolve(resolvedBase, ...tail) : resolvedBase
}

export function resolveLocalCanonicalPath(inputPath: string): string {
	return canonicalizeMacTempAlias(resolveExistingRealPath(inputPath))
}

export function resolveRemoteCanonicalPath(inputPath: string): string {
	return canonicalizeMacTempAlias(posix.resolve(inputPath))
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
	const envTmp = env.TMPDIR
	if (typeof envTmp === 'string' && envTmp.length > 0 && isAbsolute(envTmp)) {
		roots.add(resolveLocalCanonicalPath(envTmp))
		roots.add(canonicalizeMacTempAlias(resolve(envTmp)))
	}
	return [...roots]
}

export function isAtOrUnderRoot(targetPath: string, rootDir: string): boolean {
	const rel = relative(rootDir, targetPath)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function isStrictlyUnderRoot(
	targetPath: string,
	rootDir: string,
): boolean {
	const rel = relative(rootDir, targetPath)
	return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export function isInTempRoot(
	canonicalPath: string,
	roots: readonly string[],
): boolean {
	return roots.some((root) => isAtOrUnderRoot(canonicalPath, root))
}

export function isStrictlyInTempRoot(
	canonicalPath: string,
	roots: readonly string[],
): boolean {
	return roots.some((root) => isStrictlyUnderRoot(canonicalPath, root))
}
