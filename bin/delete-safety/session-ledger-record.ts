import { basename, dirname, posix } from 'node:path'
import {
	getCommandWords,
	normalizeExecutableName,
} from '../git-safety/shell-tokenizer'
import { resolveKnownDirectoryPath } from './delete-target'
import {
	isDirectChildOfTempRoot,
	isSamePathForComparison,
	isStrictlyInTempRoot,
} from './temp-root'

export interface MktempDirSpec {
	readonly host: string
	readonly explicitParent: string | null
	readonly basenamePattern: RegExp
}

interface ParsedMktempArgs {
	readonly hasDirectoryFlag: boolean
	readonly hasTFlag: boolean
	readonly explicitParent: string | null
	readonly suffix: string
	readonly template: string | null
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildTemplateRegex(template: string, suffix: string): RegExp | null {
	const match = /(X{3,})(?!.*X{3,})/.exec(template)
	if (!match?.[1] || match.index === undefined) return null
	const before = escapeRegex(template.slice(0, match.index))
	const after = escapeRegex(template.slice(match.index + match[1].length))
	const escapedSuffix = escapeRegex(suffix)
	return new RegExp(
		`^${before}[A-Za-z0-9]{${match[1].length}}${after}${escapedSuffix}$`,
	)
}

function buildPrefixOrTemplateRegex(template: string, suffix: string): RegExp {
	const escapedSuffix = escapeRegex(suffix)
	const macForm = `${escapeRegex(template)}\\.[A-Za-z0-9]{6,}${escapedSuffix}`
	const match = /(X{3,})(?!.*X{3,})/.exec(template)
	if (!match?.[1] || match.index === undefined) {
		return new RegExp(`^${macForm}$`)
	}
	const before = escapeRegex(template.slice(0, match.index))
	const after = escapeRegex(template.slice(match.index + match[1].length))
	const linuxForm = `${before}[A-Za-z0-9]{${match[1].length}}${after}${escapedSuffix}`
	return new RegExp(`^(?:${linuxForm}|${macForm})$`)
}

function parseMktempArgs(args: readonly string[]): ParsedMktempArgs {
	let hasDirectoryFlag = false
	let hasTFlag = false
	let explicitParent: string | null = null
	let suffix = ''
	const positional: string[] = []
	let afterDoubleDash = false

	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? ''
		if (!afterDoubleDash && arg === '--') {
			afterDoubleDash = true
			continue
		}
		if (afterDoubleDash || !arg.startsWith('-') || arg === '-') {
			positional.push(arg)
			continue
		}
		if (arg === '--directory') {
			hasDirectoryFlag = true
			continue
		}
		if (arg.startsWith('--tmpdir=')) {
			const dir = arg.slice('--tmpdir='.length)
			explicitParent = dir.length > 0 ? dir : null
			continue
		}
		if (arg === '--tmpdir') {
			continue
		}
		if (arg.startsWith('--suffix=')) {
			suffix = arg.slice('--suffix='.length)
			continue
		}
		if (arg === '--suffix' && i + 1 < args.length) {
			suffix = args[i + 1] ?? ''
			i++
			continue
		}
		if (arg === '-p' && i + 1 < args.length) {
			explicitParent = args[i + 1] ?? null
			i++
			continue
		}
		if (arg.startsWith('-p') && arg.length > 2) {
			explicitParent = arg.slice(2)
			continue
		}
		if (/^-[A-Za-z]+$/.test(arg)) {
			const flags = arg.slice(1)
			if (flags.includes('d')) hasDirectoryFlag = true
			if (flags.includes('t')) hasTFlag = true
		}
	}

	return {
		hasDirectoryFlag,
		hasTFlag,
		explicitParent,
		suffix,
		template: positional[0] ?? null,
	}
}

export function parseMktempDirSpec(
	segment: string,
	host: string,
): MktempDirSpec | null {
	const { words, cmdIndex, head } = getCommandWords(segment)
	if (cmdIndex < 0 || !head) return null
	let idx = cmdIndex
	let exe = normalizeExecutableName(head)
	if (exe === 'command' && idx + 1 < words.length) {
		idx++
		exe = normalizeExecutableName(words[idx] ?? null)
	}
	if (exe !== 'mktemp') return null

	const parsed = parseMktempArgs(words.slice(idx + 1))
	if (!parsed.hasDirectoryFlag) return null

	if (parsed.template === null) {
		const escapedSuffix = escapeRegex(parsed.suffix)
		return {
			host,
			explicitParent: parsed.explicitParent,
			basenamePattern: new RegExp(`^tmp\\.[A-Za-z0-9]{6,}${escapedSuffix}$`),
		}
	}

	if (parsed.hasTFlag) {
		const baseTemplate = posix.basename(parsed.template)
		return {
			host,
			explicitParent: parsed.explicitParent,
			basenamePattern: buildPrefixOrTemplateRegex(baseTemplate, parsed.suffix),
		}
	}

	const hasSlash = parsed.template.includes('/')
	const explicitParent = hasSlash
		? posix.dirname(parsed.template)
		: parsed.explicitParent
	const baseTemplate = hasSlash
		? posix.basename(parsed.template)
		: parsed.template
	const pattern = buildTemplateRegex(baseTemplate, parsed.suffix)
	if (pattern === null) return null

	return {
		host,
		explicitParent,
		basenamePattern: pattern,
	}
}

export function matchesMktempDirSpec(params: {
	readonly canonicalPath: string
	readonly spec: MktempDirSpec
	readonly tempRoots: readonly string[]
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string | undefined>>
}): boolean {
	const { canonicalPath, spec, tempRoots, cwd, env } = params
	if (!isStrictlyInTempRoot(canonicalPath, tempRoots)) return false

	const isRemote = spec.host !== 'local'
	const candidateBase = isRemote
		? posix.basename(canonicalPath)
		: basename(canonicalPath)
	if (!spec.basenamePattern.test(candidateBase)) return false

	if (spec.explicitParent !== null) {
		const resolvedParent = resolveKnownDirectoryPath(spec.explicitParent, {
			host: spec.host,
			cwd: isRemote ? null : cwd,
			env,
		})
		if (resolvedParent === null) return false
		const candidateParent = isRemote
			? posix.dirname(canonicalPath)
			: dirname(canonicalPath)
		return isSamePathForComparison(candidateParent, resolvedParent)
	}

	return isDirectChildOfTempRoot(canonicalPath, tempRoots, isRemote)
}
