import { homedir } from 'node:os'
import { isAbsolute, posix, resolve } from 'node:path'
import {
	checkDeleteTargetPolicy,
	DELETE_TARGET_REPAIR_LINE,
	type DeleteTargetMode,
	followsFinalLink,
	REMOTE_HOME_PATH,
	resolveTargetCanonicalPath,
	resolveTargetLexicalPath,
} from './delete-target-policy'
import type { LedgerEntry } from './session-ledger'
import {
	isAtOrAboveAnyTempRoot,
	isAtOrUnderRoot,
	isInTempRoot,
	isSameOrUnderForComparison,
	resolveLocalCanonicalPath,
	resolveRemoteCanonicalPath,
} from './temp-root'

const RECORDED_FOLDER_ROUTE =
	'run mktemp -d as its own command, so the path is alone on its line (for a prefix, mktemp -d -t <prefix>.XXXXXX), then use that exact path in later commands. Or create and delete in one command with D=$(mktemp -d -t <prefix>.XXXXXX) && ... && rm -rf "$D".'

export const TEMP_ROOT_REPAIR_LINE = `Repair: Delete only a folder this session recorded. For the next one, ${RECORDED_FOLDER_ROUTE} Leave a folder that was not recorded and report its path.`

export const UNRECORDED_FOLDER_MESSAGE = `delete-safety did not record every temp folder this command asked mktemp -d for, because it did not find each path alone on an output line, or could not work out the folder's parent or name from the command. The guard refuses to delete an unrecorded folder inside a temp root later.\nRepair: Next time, ${RECORDED_FOLDER_ROUTE}`

export type DeleteCheckVerdict =
	| { readonly decision: 'allow' }
	| {
			readonly decision: 'refuse'
			readonly cause: string
			readonly repair: string
	  }

export type WorkingFolder =
	| {
			readonly kind: 'known'
			readonly cwd: string
			readonly lexicalCwd: string | null
	  }
	| { readonly kind: 'mktemp'; readonly subPath: string }
	| { readonly kind: 'unknown' }

export interface TargetEvalContext {
	readonly host: string
	readonly workingFolder: WorkingFolder
	readonly deleteMode: DeleteTargetMode
	readonly env: Readonly<Record<string, string | undefined>>
	readonly tempRoots: readonly string[]
	readonly recordedEntries: readonly LedgerEntry[]
	readonly mktempVars: ReadonlyMap<string, string>
}

export interface PathExpansionContext {
	readonly host: string
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string | undefined>>
}

function getKnownCwd(folder: WorkingFolder): string | null {
	return folder.kind === 'known' ? folder.cwd : null
}

function getKnownLexicalCwd(folder: WorkingFolder): string | null {
	return folder.kind === 'known' ? folder.lexicalCwd : null
}

const COMMAND_SUBST_PATTERN = /\$\(|`/
const GLOB_OR_WILDCARD_PATTERN = /[*?]|\[[^\]]+\]|\{[^}]*(?:,|\.\.)[^}]*\}/
const SHELL_VAR_PATTERN =
	/\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]|[@*#?$!-]|\{(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])[^}]*\})/
const SHELL_VAR_GLOBAL_PATTERN = new RegExp(SHELL_VAR_PATTERN.source, 'g')

function hasGlobOrWildcard(value: string): boolean {
	return GLOB_OR_WILDCARD_PATTERN.test(
		value.replace(SHELL_VAR_GLOBAL_PATTERN, ''),
	)
}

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
	const braced =
		/^\$\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])\}(.*)$/.exec(rawWord)
	if (braced?.[1]) return { name: braced[1], suffix: braced[2] ?? '' }
	const plain =
		/^\$([A-Za-z_][A-Za-z0-9_]*|[0-9]|[@*#?$!-])(?=$|\/)(.*)$/.exec(rawWord)
	if (plain?.[1]) return { name: plain[1], suffix: plain[2] ?? '' }
	return null
}

function expandKnownLeadingPath(
	rawWord: string,
	host: string,
	env: Readonly<Record<string, string | undefined>>,
): string | null {
	const leadingVar = matchLeadingVar(rawWord)
	if (leadingVar !== null) {
		if (leadingVar.name === 'HOME') {
			if (host !== 'local') {
				return `${REMOTE_HOME_PATH}${leadingVar.suffix}`
			}
			if (typeof env.HOME !== 'string' || env.HOME.length === 0) return null
			return `${env.HOME}${leadingVar.suffix}`
		}
		if (leadingVar.name === 'TMPDIR') {
			if (typeof env.TMPDIR !== 'string' || env.TMPDIR.length === 0) return null
			return `${env.TMPDIR}${leadingVar.suffix}`
		}
		return null
	}
	if (rawWord === '~') {
		if (host !== 'local') return REMOTE_HOME_PATH
		return env.HOME && env.HOME.length > 0 ? env.HOME : homedir()
	}
	if (rawWord.startsWith('~/')) {
		const home =
			host !== 'local'
				? REMOTE_HOME_PATH
				: env.HOME && env.HOME.length > 0
					? env.HOME
					: homedir()
		return `${home}/${rawWord.slice(2)}`
	}
	if (rawWord.startsWith('~')) return null
	if (rawWord.startsWith('$')) return null
	return rawWord
}

export function resolveMktempDirectoryChange(
	rawWord: string,
	host: string,
	workingFolder: WorkingFolder,
	mktempVars: ReadonlyMap<string, string>,
): WorkingFolder | null {
	const syntheticBase = '/__mktemp_root__'
	const leadingVar = matchLeadingVar(rawWord)
	if (leadingVar !== null) {
		const mktempHost = mktempVars.get(leadingVar.name)
		if (mktempHost !== host) return null
		if (
			COMMAND_SUBST_PATTERN.test(leadingVar.suffix) ||
			hasGlobOrWildcard(leadingVar.suffix) ||
			SHELL_VAR_PATTERN.test(leadingVar.suffix)
		) {
			return null
		}
		const normalized = posix.resolve(syntheticBase, `.${leadingVar.suffix}`)
		if (!isAtOrUnderRoot(normalized, syntheticBase)) return null
		return {
			kind: 'mktemp',
			subPath: normalized.slice(syntheticBase.length),
		}
	}
	if (
		workingFolder.kind === 'mktemp' &&
		rawWord.length > 0 &&
		rawWord !== '-' &&
		!rawWord.startsWith('/') &&
		!rawWord.startsWith('~') &&
		!rawWord.startsWith('$') &&
		!COMMAND_SUBST_PATTERN.test(rawWord) &&
		!hasGlobOrWildcard(rawWord) &&
		!SHELL_VAR_PATTERN.test(rawWord)
	) {
		const currentSynthetic = posix.join(syntheticBase, workingFolder.subPath)
		const normalized = posix.resolve(currentSynthetic, rawWord)
		if (!isAtOrUnderRoot(normalized, syntheticBase)) return null
		return {
			kind: 'mktemp',
			subPath: normalized.slice(syntheticBase.length),
		}
	}
	return null
}

function expandKnownDirectoryWord(
	rawWord: string,
	ctx: PathExpansionContext,
): string | null {
	if (rawWord.length === 0 || rawWord === '-') return null
	if (rawWord.startsWith('$(') || rawWord.startsWith('`')) return null
	const expanded = expandKnownLeadingPath(rawWord, ctx.host, ctx.env)
	if (expanded === null) return null
	if (
		COMMAND_SUBST_PATTERN.test(expanded) ||
		GLOB_OR_WILDCARD_PATTERN.test(expanded) ||
		SHELL_VAR_PATTERN.test(expanded)
	) {
		return null
	}
	return expanded
}

export function resolveKnownDirectoryPath(
	rawWord: string,
	ctx: PathExpansionContext,
): string | null {
	const expanded = expandKnownDirectoryWord(rawWord, ctx)
	if (expanded === null) return null
	return resolveCanonicalForHost(expanded, ctx.host, ctx.cwd)
}

export function resolveKnownDirectoryLexicalPath(
	rawWord: string,
	ctx: PathExpansionContext & { readonly lexicalCwd: string | null },
): string | null {
	const expanded = expandKnownDirectoryWord(rawWord, ctx)
	if (expanded === null) return null
	return resolveTargetLexicalPath(expanded, ctx.host, ctx.lexicalCwd)
}

function checkLexicalTarget(
	rawWord: string,
	pathValue: string,
	ctx: TargetEvalContext,
): DeleteCheckVerdict | null {
	const lexicalPath = resolveTargetLexicalPath(
		pathValue,
		ctx.host,
		getKnownLexicalCwd(ctx.workingFolder),
	)
	if (lexicalPath === null) return null
	const policyCheck = checkDeleteTargetPolicy({
		rawWord,
		resolvedPath: lexicalPath,
		host: ctx.host,
		env: ctx.env,
		deleteMode: ctx.deleteMode,
		followFinalSymlink: followsFinalLink(pathValue, ctx.deleteMode),
	})
	if (!policyCheck.refused) return null
	return {
		decision: 'refuse',
		cause: policyCheck.cause,
		repair: policyCheck.repair,
	}
}

function evaluateMktempVarTarget(
	rawWord: string,
	suffix: string,
	baseSubPath = '',
): DeleteCheckVerdict {
	if (COMMAND_SUBST_PATTERN.test(suffix)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": command substitution in a delete target cannot be verified.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}
	if (hasGlobOrWildcard(suffix)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}" inside temp root: globs and wildcards are not allowed in temp roots.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}
	if (SHELL_VAR_PATTERN.test(suffix)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}
	const syntheticBase = '/__mktemp_root__'
	const startDir =
		baseSubPath.length > 0
			? posix.join(syntheticBase, baseSubPath)
			: syntheticBase
	const relativePart = suffix.startsWith('/') ? `.${suffix}` : suffix
	const normalized = posix.resolve(startDir, relativePart)
	if (!isAtOrUnderRoot(normalized, syntheticBase)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}" inside temp root: path traverses outside the created temp folder.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}
	return { decision: 'allow' }
}

function hasDynamicParentTraversal(pathValue: string): boolean {
	const segments = pathValue.split('/')
	let seenDynamic = false
	for (const seg of segments) {
		if (/[*?[{`$]/.test(seg)) {
			seenDynamic = true
		}
		if (!seenDynamic) continue
		if (seg === '..') return true
		if (seg.replace(SHELL_VAR_GLOBAL_PATTERN, '') === '..') return true
	}
	return false
}

function hasGuardedLeadingBrace(pathValue: string): boolean {
	if (!pathValue.startsWith('{')) return false
	const closeIndex = pathValue.indexOf('}')
	if (closeIndex < 0) return true
	const body = pathValue.slice(1, closeIndex)
	if (!body.includes(',') && !body.includes('..')) return false
	return (
		body.includes('/') ||
		body.includes('~') ||
		body.includes('$') ||
		body.includes('..') ||
		body.includes('{')
	)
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
			entry.host === ctx.host &&
			isSameOrUnderForComparison(resolvedPath, entry.path),
	)
	if (allowed) return { decision: 'allow' }
	return {
		decision: 'refuse',
		cause: `Refused delete of "${rawWord}" inside temp root on ${ctx.host}: this session did not record creating it.`,
		repair: TEMP_ROOT_REPAIR_LINE,
	}
}

function evaluateDynamicTarget(
	rawWord: string,
	expanded: string,
	ctx: TargetEvalContext,
): DeleteCheckVerdict {
	const hasCmdSubst = COMMAND_SUBST_PATTERN.test(expanded)
	const hasWildcard = hasGlobOrWildcard(expanded)
	if (hasDynamicParentTraversal(expanded)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": dynamic path with ".." cannot be verified and could reach a guarded folder.`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}
	if (hasGuardedLeadingBrace(expanded)) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": leading brace expansion cannot be verified and could reach a guarded folder.`,
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}
	const staticPrefix = extractStaticPrefix(expanded)
	const prefixToResolve = staticPrefix.length > 0 ? staticPrefix : '.'
	const resolvedPrefix = resolveCanonicalForHost(
		prefixToResolve,
		ctx.host,
		getKnownCwd(ctx.workingFolder),
	)
	if (resolvedPrefix === null) {
		return {
			decision: 'refuse',
			cause: hasCmdSubst
				? `Refused delete of "${rawWord}": command substitution in a delete target cannot be verified.`
				: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}
	const inTemp = isInTempRoot(resolvedPrefix, ctx.tempRoots)
	if (hasCmdSubst) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": command substitution in a delete target cannot be verified.`,
			repair: inTemp ? TEMP_ROOT_REPAIR_LINE : DELETE_TARGET_REPAIR_LINE,
		}
	}
	if (!inTemp) {
		if (isAtOrAboveAnyTempRoot(resolvedPrefix, ctx.tempRoots)) {
			return {
				decision: 'refuse',
				cause: `Refused delete of "${rawWord}": target is at or above a temp root and could reach unrecorded temp folders.`,
				repair: TEMP_ROOT_REPAIR_LINE,
			}
		}
		const policyCheck = checkDeleteTargetPolicy({
			rawWord,
			resolvedPath: resolvedPrefix,
			host: ctx.host,
			env: ctx.env,
			deleteMode: ctx.deleteMode,
		})
		if (policyCheck.refused) {
			return {
				decision: 'refuse',
				cause: policyCheck.cause,
				repair: policyCheck.repair,
			}
		}
		return (
			checkLexicalTarget(rawWord, prefixToResolve, ctx) ?? { decision: 'allow' }
		)
	}
	if (hasWildcard) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}" inside temp root: globs and wildcards are not allowed in temp roots.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}
	return {
		decision: 'refuse',
		cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
		repair: TEMP_ROOT_REPAIR_LINE,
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
			repair: DELETE_TARGET_REPAIR_LINE,
		}
	}

	const leadingVar = matchLeadingVar(rawWord)
	if (leadingVar !== null) {
		const mktempHost = ctx.mktempVars.get(leadingVar.name)
		if (mktempHost !== undefined && mktempHost === ctx.host) {
			return evaluateMktempVarTarget(rawWord, leadingVar.suffix)
		}
	}

	if (
		ctx.workingFolder.kind === 'mktemp' &&
		!rawWord.startsWith('/') &&
		!rawWord.startsWith('~') &&
		!rawWord.startsWith('$') &&
		!rawWord.startsWith('{')
	) {
		return evaluateMktempVarTarget(rawWord, rawWord, ctx.workingFolder.subPath)
	}

	const expanded = expandKnownLeadingPath(rawWord, ctx.host, ctx.env)
	if (expanded === null) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}

	if (
		COMMAND_SUBST_PATTERN.test(expanded) ||
		GLOB_OR_WILDCARD_PATTERN.test(expanded) ||
		SHELL_VAR_PATTERN.test(expanded)
	) {
		return evaluateDynamicTarget(rawWord, expanded, ctx)
	}

	const resolvedTarget = resolveTargetCanonicalPath(
		expanded,
		ctx.host,
		getKnownCwd(ctx.workingFolder),
		ctx.deleteMode,
	)
	if (resolvedTarget === null) {
		return {
			decision: 'refuse',
			cause: `Refused delete of "${rawWord}": target location is unknown and could resolve inside a temp root.`,
			repair: TEMP_ROOT_REPAIR_LINE,
		}
	}
	if (!isInTempRoot(resolvedTarget, ctx.tempRoots)) {
		if (isAtOrAboveAnyTempRoot(resolvedTarget, ctx.tempRoots)) {
			return {
				decision: 'refuse',
				cause: `Refused delete of "${rawWord}": target is at or above a temp root and could reach unrecorded temp folders.`,
				repair: TEMP_ROOT_REPAIR_LINE,
			}
		}
		const policyCheck = checkDeleteTargetPolicy({
			rawWord,
			resolvedPath: resolvedTarget,
			host: ctx.host,
			env: ctx.env,
			deleteMode: ctx.deleteMode,
			followFinalSymlink: followsFinalLink(expanded, ctx.deleteMode),
		})
		if (policyCheck.refused) {
			return {
				decision: 'refuse',
				cause: policyCheck.cause,
				repair: policyCheck.repair,
			}
		}
		return checkLexicalTarget(rawWord, expanded, ctx) ?? { decision: 'allow' }
	}
	const tempVerdict = evaluateConcreteTempTarget(rawWord, resolvedTarget, ctx)
	if (tempVerdict.decision === 'refuse') return tempVerdict
	const lexicalPath = resolveTargetLexicalPath(
		expanded,
		ctx.host,
		getKnownLexicalCwd(ctx.workingFolder),
	)
	if (
		lexicalPath !== null &&
		ctx.recordedEntries.some(
			(entry) =>
				entry.host === ctx.host &&
				isSameOrUnderForComparison(lexicalPath, entry.path),
		)
	) {
		return tempVerdict
	}
	return checkLexicalTarget(rawWord, expanded, ctx) ?? tempVerdict
}
