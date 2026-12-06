import { homedir, tmpdir } from 'node:os'
import { isAbsolute, posix, resolve } from 'node:path'
import type { LedgerEntry } from './session-ledger'
import {
	isAtOrUnderRoot,
	isInTempRoot,
	resolveLocalCanonicalPath,
	resolveRemoteCanonicalPath,
} from './temp-root'

export type DeleteCheckVerdict =
	| { readonly decision: 'allow' }
	| { readonly decision: 'refuse'; readonly cause: string }

export interface TargetEvalContext {
	readonly host: string
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string | undefined>>
	readonly tempRoots: readonly string[]
	readonly recordedEntries: readonly LedgerEntry[]
	readonly mktempVars: ReadonlyMap<string, string>
}

const COMMAND_SUBST_PATTERN = /\$\(|`/
const GLOB_OR_WILDCARD_PATTERN = /[*?]|\[[^\]]+\]|\{[^}]*(?:,|\.\.)[^}]*\}/
const SHELL_VAR_PATTERN =
	/\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*[^}]*\})/

export function resolveCanonicalForHost(
	rawPath: string,
	host: string,
	cwd: string | null,
): string | null {
	if (host === 'local') {
		if (isAbsolute(rawPath)) return resolveLocalCanonicalPath(rawPath)
		if (cwd === null) return null
		return resolveLocalCanonicalPath(resolve(cwd, rawPath))
	}
	if (rawPath.startsWith('/')) return resolveRemoteCanonicalPath(rawPath)
	if (cwd === null) return null
	return resolveRemoteCanonicalPath(posix.resolve(cwd, rawPath))
}

function matchLeadingVar(
	rawWord: string,
): { readonly name: string; readonly suffix: string } | null {
	const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}(.*)$/.exec(rawWord)
	if (braced?.[1]) return { name: braced[1], suffix: braced[2] ?? '' }
	const plain = /^\$([A-Za-z_][A-Za-z0-9_]*)(?=$|\/)(.*)$/.exec(rawWord)
	if (plain?.[1]) return { name: plain[1], suffix: plain[2] ?? '' }
	return null
}

function evaluateMktempVarTarget(
	rawWord: string,
	suffix: string,
): DeleteCheckVerdict {
	if (COMMAND_SUBST_PATTERN.test(suffix)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": command substitution in a delete target cannot be verified.`,
		}
	}
	if (GLOB_OR_WILDCARD_PATTERN.test(suffix)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}" inside temp root: globs and wildcards are not allowed in temp roots.`,
		}
	}
	if (SHELL_VAR_PATTERN.test(suffix)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
		}
	}
	const syntheticBase = '/__mktemp_root__'
	const normalized = posix.resolve(syntheticBase, `.${suffix}`)
	if (!isAtOrUnderRoot(normalized, syntheticBase)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}" inside temp root: path traverses outside the created temp folder.`,
		}
	}
	return { decision: 'allow' }
}

function extractStaticPrefix(pathValue: string): string {
	const dynamicIndex = pathValue.search(/[*?[{`$]/)
	if (dynamicIndex < 0) return pathValue
	const before = pathValue.slice(0, dynamicIndex)
	const lastSlash = before.lastIndexOf('/')
	if (lastSlash < 0) return ''
	return lastSlash === 0 ? '/' : before.slice(0, lastSlash)
}

function evaluateConcreteTempTarget(
	rawWord: string,
	resolvedPath: string,
	ctx: TargetEvalContext,
): DeleteCheckVerdict {
	const allowed = ctx.recordedEntries.some(
		(entry) =>
			entry.host === ctx.host && isAtOrUnderRoot(resolvedPath, entry.path),
	)
	if (allowed) return { decision: 'allow' }
	return {
		decision: 'refuse',
		cause: `Refused delete of "${rawWord}" inside temp root on ${ctx.host}: this session did not record creating it.`,
	}
}

export function evaluateTargetWord(
	rawWord: string,
	ctx: TargetEvalContext,
): DeleteCheckVerdict {
	if (rawWord.length === 0) return { decision: 'allow' }
	if (rawWord.startsWith('$(') || rawWord.startsWith('`')) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": command substitution in a delete target cannot be verified.`,
		}
	}

	const home = ctx.env.HOME || homedir()
	const envTmp = ctx.env.TMPDIR || tmpdir()
	let expanded = rawWord

	const leadingVar = matchLeadingVar(rawWord)
	if (leadingVar !== null) {
		const mktempHost = ctx.mktempVars.get(leadingVar.name)
		if (mktempHost !== undefined && mktempHost === ctx.host) {
			return evaluateMktempVarTarget(rawWord, leadingVar.suffix)
		}
		if (leadingVar.name === 'HOME') {
			expanded = `${home}${leadingVar.suffix}`
		} else if (leadingVar.name === 'TMPDIR') {
			expanded = `${envTmp}${leadingVar.suffix}`
		} else {
			return {
				decision: 'refuse',
				cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
			}
		}
	} else if (rawWord === '~') {
		expanded = home
	} else if (rawWord.startsWith('~/')) {
		expanded = resolve(home, rawWord.slice(2))
	} else if (/^\$/.test(rawWord)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
		}
	}

	const hasCmdSubst = COMMAND_SUBST_PATTERN.test(expanded)
	const hasWildcard = GLOB_OR_WILDCARD_PATTERN.test(expanded)
	const hasVar = SHELL_VAR_PATTERN.test(expanded)

	if (hasCmdSubst || hasWildcard || hasVar) {
		const staticPrefix = extractStaticPrefix(expanded)
		if (staticPrefix.length === 0) {
			return {
				decision: 'refuse',
				cause: hasCmdSubst
					? `Refused delete of "${rawWord}": command substitution in a delete target cannot be verified.`
					: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
			}
		}
		const resolvedPrefix = resolveCanonicalForHost(
			staticPrefix,
			ctx.host,
			ctx.cwd,
		)
		if (resolvedPrefix === null) {
			return {
				decision: 'refuse',
				cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
			}
		}
		if (!isInTempRoot(resolvedPrefix, ctx.tempRoots)) {
			return { decision: 'allow' }
		}
		if (hasCmdSubst) {
			return {
				decision: 'refuse',
				cause: `Refused delete of "${rawWord}": command substitution in a delete target cannot be verified.`,
			}
		}
		if (hasWildcard) {
			return {
				decision: 'refuse',
				cause: `Refused delete of "${rawWord}" inside temp root: globs and wildcards are not allowed in temp roots.`,
			}
		}
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
		}
	}

	const resolvedTarget = resolveCanonicalForHost(expanded, ctx.host, ctx.cwd)
	if (resolvedTarget === null) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
		}
	}
	if (!isInTempRoot(resolvedTarget, ctx.tempRoots)) {
		return { decision: 'allow' }
	}
	return evaluateConcreteTempTarget(rawWord, resolvedTarget, ctx)
}
