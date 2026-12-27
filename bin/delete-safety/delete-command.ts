import {
	extractCommandSubstitutions,
	extractWrappedShellCommand,
	getCommandWords,
	normalizeExecutableName,
	splitShellSegments,
	splitShellWords,
} from '../git-safety/shell-tokenizer'
import {
	type DeleteCheckVerdict,
	evaluateTargetWord,
	resolveKnownDirectoryLexicalPath,
	resolveKnownDirectoryPath,
	TEMP_ROOT_REPAIR_LINE,
} from './delete-target'
import { type MktempDirSpec, parseMktempDirSpec } from './session-ledger-record'
import type { LedgerEntry } from './session-ledger'
import { collectTempRoots } from './temp-root'

interface AnalysisContext {
	readonly host: string
	readonly cwd: string | null
	readonly lexicalCwd: string | null
	readonly env: Readonly<Record<string, string | undefined>>
	readonly tempRoots: readonly string[]
	readonly recordedEntries: readonly LedgerEntry[]
	readonly mktempVars: Map<string, string>
	readonly depth: number
}

const MAX_DEPTH = 4
const DELETE_EXECUTABLES = new Set(['rm', 'rmdir', 'trash'])
const FIND_EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir'])
const ASSIGNMENT_DECLARATION_HEADS = new Set([
	'export',
	'local',
	'readonly',
	'declare',
	'typeset',
])
const SSH_OPTIONS_WITH_VALUE = new Set([
	'-B',
	'-b',
	'-c',
	'-D',
	'-E',
	'-e',
	'-F',
	'-I',
	'-i',
	'-J',
	'-L',
	'-l',
	'-m',
	'-O',
	'-o',
	'-p',
	'-Q',
	'-R',
	'-S',
	'-W',
	'-w',
])
const DELETE_KEYWORD_PATTERN = /\b(?:rm|rmdir|trash|find|xargs|ssh)\b/

function extractCdTarget(args: readonly string[]): string | null {
	let afterDoubleDash = false
	for (const arg of args) {
		if (!afterDoubleDash && arg === '--') {
			afterDoubleDash = true
			continue
		}
		if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') continue
		return arg
	}
	return null
}

interface WorkingFolder {
	readonly cwd: string | null
	readonly lexicalCwd: string | null
}

const UNKNOWN_WORKING_FOLDER: WorkingFolder = { cwd: null, lexicalCwd: null }

function resolveDirectoryChangeCwd(
	exe: 'cd' | 'pushd',
	args: readonly string[],
	ctx: AnalysisContext,
): WorkingFolder {
	const targetArg = extractCdTarget(args) ?? (exe === 'cd' ? '~' : null)
	if (targetArg === null) return UNKNOWN_WORKING_FOLDER
	return {
		cwd: resolveKnownDirectoryPath(targetArg, ctx),
		lexicalCwd: resolveKnownDirectoryLexicalPath(targetArg, ctx),
	}
}

function parseSshInvocation(
	words: readonly string[],
	cmdIndex: number,
): { readonly host: string; readonly remoteCommand: string } | null {
	let i = cmdIndex + 1
	while (i < words.length) {
		const word = words[i] ?? ''
		if (word === '--') {
			i++
			break
		}
		if (!word.startsWith('-')) break
		if (SSH_OPTIONS_WITH_VALUE.has(word)) {
			i += 2
			continue
		}
		i++
	}
	const host = words[i]
	if (!host) return null
	const rawRemoteParts = words.slice(i + 1)
	const remoteParts =
		rawRemoteParts[0] === '--' ? rawRemoteParts.slice(1) : rawRemoteParts
	if (remoteParts.length === 0) return null
	return { host, remoteCommand: remoteParts.join(' ') }
}

function isMktempDirInvocation(segment: string): boolean {
	return parseMktempDirSpec(segment, 'local') !== null
}

function extractAssignment(
	segment: string,
): { readonly name: string; readonly rawValue: string } | null {
	const { cmdIndex, head } = getCommandWords(segment)
	if (cmdIndex >= 0 && !ASSIGNMENT_DECLARATION_HEADS.has(head ?? '')) {
		return null
	}
	const match = segment
		.trim()
		.match(
			/^(?:(?:export|local|readonly|declare|typeset)(?:\s+-[A-Za-z]+)*\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s,
		)
	if (!match?.[1]) return null
	return { name: match[1], rawValue: match[2] ?? '' }
}

function unwrapSubstitutionBody(rawValue: string): string | null {
	const trimmed = rawValue.trim()
	const unwrapped =
		trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
			? trimmed.slice(1, -1).trim()
			: trimmed
	if (unwrapped.startsWith('$(') && unwrapped.endsWith(')')) {
		return unwrapped.slice(2, -1).trim()
	}
	if (
		unwrapped.length >= 2 &&
		unwrapped.startsWith('`') &&
		unwrapped.endsWith('`')
	) {
		return unwrapped.slice(1, -1).trim()
	}
	return null
}

function detectMktempVarHost(
	substBody: string,
	currentHost: string,
): string | null {
	if (isMktempDirInvocation(substBody)) return currentHost
	const { words, cmdIndex, head } = getCommandWords(substBody)
	if (cmdIndex >= 0 && normalizeExecutableName(head) === 'ssh') {
		const ssh = parseSshInvocation(words, cmdIndex)
		if (
			ssh &&
			findMktempDirSpecs(ssh.remoteCommand).some((spec) => spec.host === 'local')
		) {
			return ssh.host
		}
	}
	return null
}

function updateMktempVars(segment: string, ctx: AnalysisContext): void {
	const words = splitShellWords(segment)
	if (words[0] === 'unset') {
		for (const arg of words.slice(1)) {
			if (!arg.startsWith('-')) ctx.mktempVars.delete(arg)
		}
		return
	}
	const assignment = extractAssignment(segment)
	if (!assignment) return
	const body = unwrapSubstitutionBody(assignment.rawValue)
	if (body !== null) {
		const mktempHost = detectMktempVarHost(body, ctx.host)
		if (mktempHost !== null) {
			ctx.mktempVars.set(assignment.name, mktempHost)
			return
		}
	}
	ctx.mktempVars.delete(assignment.name)
}

function collectPositionalTargets(args: readonly string[]): readonly string[] {
	const targets: string[] = []
	let afterDoubleDash = false
	for (const arg of args) {
		if (!afterDoubleDash && arg === '--') {
			afterDoubleDash = true
			continue
		}
		if (!afterDoubleDash && arg.startsWith('-')) continue
		targets.push(arg)
	}
	return targets
}

function collectFindExecActionArgs(
	args: readonly string[],
	startIndex: number,
): { readonly actionArgs: readonly string[]; readonly nextIndex: number } {
	const actionArgs: string[] = []
	let index = startIndex
	while (index < args.length) {
		const token = args[index] ?? ''
		if (token === ';' || token === '+') break
		actionArgs.push(token)
		index++
	}
	return { actionArgs, nextIndex: index }
}

function findDeleteTargets(args: readonly string[]): readonly string[] | null {
	let isDeleting = false
	const actionTargets: string[] = []
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? ''
		if (arg === '-delete') {
			isDeleting = true
			continue
		}
		if (FIND_EXEC_FLAGS.has(arg)) {
			const execTarget = normalizeExecutableName(args[i + 1] ?? null)
			const { actionArgs, nextIndex } = collectFindExecActionArgs(args, i + 2)
			if (execTarget !== null && DELETE_EXECUTABLES.has(execTarget)) {
				isDeleting = true
				for (const target of collectPositionalTargets(actionArgs)) {
					if (target !== '{}') {
						actionTargets.push(target)
					}
				}
			}
			i = nextIndex
		}
	}
	if (!isDeleting) return null
	const searchRoots: string[] = []
	for (const arg of args) {
		if (
			arg.startsWith('-') ||
			arg === '!' ||
			arg === '(' ||
			arg === ')' ||
			arg === ','
		) {
			break
		}
		searchRoots.push(arg)
	}
	const roots = searchRoots.length > 0 ? searchRoots : ['.']
	return [...actionTargets, ...roots]
}

function checkTargets(
	targets: readonly string[],
	ctx: AnalysisContext,
): DeleteCheckVerdict {
	for (const target of targets) {
		const verdict = evaluateTargetWord(target, ctx)
		if (verdict.decision === 'refuse') return verdict
	}
	return { decision: 'allow' }
}

function checkSegment(
	segment: string,
	ctx: AnalysisContext,
): {
	readonly verdict: DeleteCheckVerdict
	readonly nextFolder: WorkingFolder
} {
	updateMktempVars(segment, ctx)
	const { words, cmdIndex, head } = getCommandWords(segment)
	let nextFolder: WorkingFolder = { cwd: ctx.cwd, lexicalCwd: ctx.lexicalCwd }

	if (cmdIndex >= 0 && head) {
		const exe = normalizeExecutableName(head)
		const args = words.slice(cmdIndex + 1)

		if (exe === 'cd' || exe === 'pushd') {
			nextFolder = resolveDirectoryChangeCwd(exe, args, ctx)
		} else if (exe === 'popd') {
			nextFolder = UNKNOWN_WORKING_FOLDER
		} else if (exe !== null && DELETE_EXECUTABLES.has(exe)) {
			const verdict = checkTargets(collectPositionalTargets(args), ctx)
			if (verdict.decision === 'refuse') return { verdict, nextFolder }
		} else if (exe === 'find') {
			const findTargets = findDeleteTargets(args)
			if (findTargets !== null) {
				const verdict = checkTargets(findTargets, ctx)
				if (verdict.decision === 'refuse') return { verdict, nextFolder }
			}
		} else if (exe === 'ssh') {
			const ssh = parseSshInvocation(words, cmdIndex)
			if (ssh) {
				const remoteVerdict = checkCommandWithContext(ssh.remoteCommand, {
					...ctx,
					host: ssh.host,
					...UNKNOWN_WORKING_FOLDER,
					depth: ctx.depth + 1,
				})
				if (remoteVerdict.decision === 'refuse') {
					return { verdict: remoteVerdict, nextFolder }
				}
			}
		} else if (exe === 'xargs') {
			const wrapped = extractWrappedShellCommand(segment)
			if (wrapped) {
				const wrappedWords = getCommandWords(wrapped)
				const wrappedExe = normalizeExecutableName(wrappedWords.head)
				if (wrappedExe !== null && DELETE_EXECUTABLES.has(wrappedExe)) {
					const explicitTargets = collectPositionalTargets(
						wrappedWords.words.slice(wrappedWords.cmdIndex + 1),
					)
					const explicitVerdict = checkTargets(explicitTargets, ctx)
					if (explicitVerdict.decision === 'refuse') {
						return { verdict: explicitVerdict, nextFolder }
					}
					return {
						verdict: {
							decision: 'refuse',
							cause: `Refused delete via xargs ${wrappedExe}: targets from stdin are unknown and could resolve inside a temp root.`,
							repair: TEMP_ROOT_REPAIR_LINE,
						},
						nextFolder,
					}
				}
			}
		}
	}

	const wrapped = extractWrappedShellCommand(segment)
	if (wrapped) {
		const wrappedVerdict = checkCommandWithContext(wrapped, {
			...ctx,
			...nextFolder,
			depth: ctx.depth + 1,
		})
		if (wrappedVerdict.decision === 'refuse') {
			return { verdict: wrappedVerdict, nextFolder }
		}
	}

	for (const nested of extractCommandSubstitutions(segment)) {
		const nestedVerdict = checkCommandWithContext(nested, {
			...ctx,
			...nextFolder,
			depth: ctx.depth + 1,
		})
		if (nestedVerdict.decision === 'refuse') {
			return { verdict: nestedVerdict, nextFolder }
		}
	}

	return { verdict: { decision: 'allow' }, nextFolder }
}

function checkCommandWithContext(
	command: string,
	ctx: AnalysisContext,
): DeleteCheckVerdict {
	if (ctx.depth > MAX_DEPTH) {
		return DELETE_KEYWORD_PATTERN.test(command)
			? {
					decision: 'refuse',
					cause: 'Refused delete command: shell nesting too deep to verify safely.',
					repair: TEMP_ROOT_REPAIR_LINE,
				}
			: { decision: 'allow' }
	}
	const parsed = splitShellSegments(command)
	if (parsed.unbalanced) {
		return DELETE_KEYWORD_PATTERN.test(command)
			? {
					decision: 'refuse',
					cause: 'Refused delete command: shell syntax could not be parsed safely.',
					repair: TEMP_ROOT_REPAIR_LINE,
				}
			: { decision: 'allow' }
	}
	let currentFolder: WorkingFolder = {
		cwd: ctx.cwd,
		lexicalCwd: ctx.lexicalCwd,
	}
	for (const segment of parsed.segments) {
		const step = checkSegment(segment, { ...ctx, ...currentFolder })
		if (step.verdict.decision === 'refuse') return step.verdict
		currentFolder = step.nextFolder
	}
	return { decision: 'allow' }
}

export function checkDeleteCommand(params: {
	readonly command: string
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string | undefined>>
	readonly recordedEntries: readonly LedgerEntry[]
	readonly tempRoots?: readonly string[]
}): DeleteCheckVerdict {
	const tempRoots = params.tempRoots ?? collectTempRoots(params.env)
	return checkCommandWithContext(params.command, {
		host: 'local',
		cwd: params.cwd,
		lexicalCwd: params.cwd,
		env: params.env,
		tempRoots,
		recordedEntries: params.recordedEntries,
		mktempVars: new Map(),
		depth: 0,
	})
}

function collectMktempSpecs(
	command: string,
	currentHost: string,
	specs: MktempDirSpec[],
	depth: number,
): void {
	if (depth > MAX_DEPTH) return
	const parsed = splitShellSegments(command)
	if (parsed.unbalanced) return
	for (const segment of parsed.segments) {
		const spec = parseMktempDirSpec(segment, currentHost)
		if (spec !== null) {
			specs.push(spec)
		}
		const { words, cmdIndex, head } = getCommandWords(segment)
		if (cmdIndex >= 0 && normalizeExecutableName(head) === 'ssh') {
			const ssh = parseSshInvocation(words, cmdIndex)
			if (ssh) {
				collectMktempSpecs(ssh.remoteCommand, ssh.host, specs, depth + 1)
			}
		}
		const wrapped = extractWrappedShellCommand(segment)
		if (wrapped) {
			collectMktempSpecs(wrapped, currentHost, specs, depth + 1)
		}
		for (const nested of extractCommandSubstitutions(segment)) {
			collectMktempSpecs(nested, currentHost, specs, depth + 1)
		}
	}
}

export function findMktempDirSpecs(command: string): readonly MktempDirSpec[] {
	const specs: MktempDirSpec[] = []
	collectMktempSpecs(command, 'local', specs, 0)
	return specs
}
