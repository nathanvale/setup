import {
	extractCommandSubstitutions,
	extractWrappedShellCommand,
	getCommandWords,
	normalizeExecutableName,
	splitShellSegments,
	splitShellWords,
	tokenizeShell,
} from '../git-safety/shell-tokenizer'
import {
	collectPositionalTargets,
	DELETE_EXECUTABLES,
	DELETE_KEYWORD_PATTERN,
	extractCdTarget,
	extractWrapperChdirTarget,
	planFindDelete,
	resolveDeleteMode,
	resolveFindDeleteMode,
	stripRedirectionTokens,
} from './delete-command-parse'
import {
	type DeleteCheckVerdict,
	evaluateTargetWord,
	resolveKnownDirectoryLexicalPath,
	resolveKnownDirectoryPath,
	resolveMktempDirectoryChange,
	TEMP_ROOT_REPAIR_LINE,
	type WorkingFolder,
} from './delete-target'
import type { DeleteTargetMode } from './delete-target-policy'
import {
	readLiteralAssignmentValue,
	substituteKnownVariables,
} from './shell-value'
import { type MktempDirSpec, parseMktempDirSpec } from './session-ledger-record'
import type { LedgerEntry } from './session-ledger'
import { collectTempRoots } from './temp-root'

interface AnalysisContext {
	readonly host: string
	readonly workingFolder: WorkingFolder
	readonly env: Readonly<Record<string, string | undefined>>
	readonly tempRoots: readonly string[]
	readonly recordedEntries: readonly LedgerEntry[]
	readonly mktempVars: Map<string, string>
	readonly knownValues: Map<string, string>
	readonly depth: number
}

type FolderStates = readonly [WorkingFolder, ...WorkingFolder[]]

interface CommandStep {
	readonly verdict: DeleteCheckVerdict
	readonly nextFolders: FolderStates
}

function joinFolderStates(
	first: FolderStates,
	...rest: readonly (readonly WorkingFolder[])[]
): FolderStates {
	const seen = new Set<string>()
	const joined: WorkingFolder[] = []
	for (const folder of [...first, ...rest.flat()]) {
		const key = JSON.stringify(folder)
		if (seen.has(key)) continue
		seen.add(key)
		joined.push(folder)
	}
	const [head = first[0], ...tail] = joined
	return [head, ...tail]
}

const MAX_DEPTH = 4
const IN_SHELL_WRAPPERS = new Set(['command', 'builtin'])
const LEADING_CONTROL_FLOW_KEYWORD =
	/^(?:if|then|elif|else|fi|while|until|do|done|esac|!)(?=\s|$)/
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
const UNKNOWN_WORKING_FOLDER: WorkingFolder = { kind: 'unknown' }

function resolveDirectoryChangeCwd(
	exe: 'cd' | 'pushd',
	args: readonly string[],
	ctx: AnalysisContext,
): WorkingFolder {
	const cleanedArgs = stripRedirectionTokens(args)
	const targetArg = extractCdTarget(cleanedArgs) ?? (exe === 'cd' ? '~' : null)
	if (targetArg === null) return UNKNOWN_WORKING_FOLDER
	const mktempFolder = resolveMktempDirectoryChange(
		targetArg,
		ctx.host,
		ctx.workingFolder,
		ctx.mktempVars,
	)
	if (mktempFolder !== null) return mktempFolder
	const currentCwd =
		ctx.workingFolder.kind === 'known' ? ctx.workingFolder.cwd : null
	const currentLexicalCwd =
		ctx.workingFolder.kind === 'known' ? ctx.workingFolder.lexicalCwd : null
	const cwd = resolveKnownDirectoryPath(targetArg, {
		host: ctx.host,
		cwd: currentCwd,
		env: ctx.env,
	})
	if (cwd === null) return UNKNOWN_WORKING_FOLDER
	const lexicalCwd = resolveKnownDirectoryLexicalPath(targetArg, {
		host: ctx.host,
		cwd: currentCwd,
		lexicalCwd: currentLexicalCwd,
		env: ctx.env,
	})
	return { kind: 'known', cwd, lexicalCwd }
}

export function parseSshInvocation(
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

export function extractAssignment(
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

export function unwrapSubstitutionBody(rawValue: string): string | null {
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

function updateAssignedVariables(segment: string, ctx: AnalysisContext): void {
	const words = splitShellWords(segment)
	if (words[0] === 'unset') {
		for (const arg of words.slice(1)) {
			if (arg.startsWith('-')) continue
			ctx.mktempVars.delete(arg)
			ctx.knownValues.delete(arg)
		}
		return
	}
	const assignment = extractAssignment(segment)
	if (!assignment) return
	const literalValue = readLiteralAssignmentValue(assignment.rawValue)
	if (literalValue === null) ctx.knownValues.delete(assignment.name)
	else ctx.knownValues.set(assignment.name, literalValue)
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

function checkTargets(
	targets: readonly string[],
	ctx: AnalysisContext,
	deleteMode: DeleteTargetMode = 'recursive-or-directory',
): DeleteCheckVerdict {
	for (const target of targets) {
		const substituted = substituteKnownVariables(target, ctx.knownValues)
		const spellings = substituted === null ? [target] : [target, substituted]
		for (const spelling of spellings) {
			const verdict = evaluateTargetWord(spelling, { ...ctx, deleteMode })
			if (verdict.decision === 'refuse') return verdict
		}
	}
	return { decision: 'allow' }
}

function checkSegment(segment: string, ctx: AnalysisContext): CommandStep {
	updateAssignedVariables(segment, ctx)
	const { words, cmdIndex, head } = getCommandWords(segment)
	let nextFolders: FolderStates = [ctx.workingFolder]
	let exe: string | null = null
	let args: readonly string[] = []

	if (cmdIndex >= 0 && head) {
		exe = normalizeExecutableName(head)
		args = words.slice(cmdIndex + 1)

		if (exe === 'cd' || exe === 'pushd') {
			nextFolders = [resolveDirectoryChangeCwd(exe, args, ctx)]
		} else if (exe === 'popd') {
			nextFolders = [UNKNOWN_WORKING_FOLDER]
		} else if (exe !== null && DELETE_EXECUTABLES.has(exe)) {
			const cleanedArgs = stripRedirectionTokens(args)
			const deleteMode = resolveDeleteMode(exe, cleanedArgs)
			const verdict = checkTargets(
				collectPositionalTargets(cleanedArgs),
				ctx,
				deleteMode,
			)
			if (verdict.decision === 'refuse') return { verdict, nextFolders }
		} else if (exe === 'find') {
			const plan = planFindDelete(args)
			for (const script of plan.inlineScripts) {
				const scriptResult = checkCommandState(script, {
					...ctx,
					depth: ctx.depth + 1,
				})
				if (scriptResult.verdict.decision === 'refuse') {
					return { verdict: scriptResult.verdict, nextFolders }
				}
			}
			if (plan.targets.length > 0) {
				const verdict = checkTargets(
					plan.targets,
					ctx,
					resolveFindDeleteMode(args),
				)
				if (verdict.decision === 'refuse') return { verdict, nextFolders }
			}
		} else if (exe === 'ssh') {
			const ssh = parseSshInvocation(words, cmdIndex)
			if (ssh) {
				const remoteResult = checkCommandState(ssh.remoteCommand, {
					...ctx,
					host: ssh.host,
					workingFolder: UNKNOWN_WORKING_FOLDER,
					depth: ctx.depth + 1,
				})
				if (remoteResult.verdict.decision === 'refuse') {
					return { verdict: remoteResult.verdict, nextFolders }
				}
			}
		} else if (exe === 'xargs') {
			let currentWrapped = extractWrappedShellCommand(segment)
			for (
				let stepCount = 0;
				currentWrapped && stepCount <= MAX_DEPTH;
				stepCount++
			) {
				const wrappedWords = getCommandWords(currentWrapped)
				const wrappedExe = normalizeExecutableName(wrappedWords.head)
				if (wrappedExe !== null && DELETE_EXECUTABLES.has(wrappedExe)) {
					const wrappedArgs = stripRedirectionTokens(
						wrappedWords.words.slice(wrappedWords.cmdIndex + 1),
					)
					const deleteMode = resolveDeleteMode(wrappedExe, wrappedArgs)
					const explicitTargets = collectPositionalTargets(wrappedArgs)
					const explicitVerdict = checkTargets(explicitTargets, ctx, deleteMode)
					if (explicitVerdict.decision === 'refuse') {
						return { verdict: explicitVerdict, nextFolders }
					}
					return {
						verdict: {
							decision: 'refuse',
							cause: `Refused delete via xargs ${wrappedExe}: targets from stdin are unknown and could resolve inside a temp root.`,
							repair: TEMP_ROOT_REPAIR_LINE,
						},
						nextFolders,
					}
				}
				currentWrapped = extractWrappedShellCommand(currentWrapped)
			}
		}
	}

	const wrapped = extractWrappedShellCommand(segment)
	if (wrapped) {
		let wrappedFolder = ctx.workingFolder
		if (exe === 'env' || exe === 'sudo') {
			const chdirTarget = extractWrapperChdirTarget(exe, args)
			if (chdirTarget !== null) {
				wrappedFolder = resolveDirectoryChangeCwd('cd', [chdirTarget], ctx)
			}
		}
		const wrappedResult = checkCommandState(wrapped, {
			...ctx,
			workingFolder: wrappedFolder,
			depth: ctx.depth + 1,
		})
		if (wrappedResult.verdict.decision === 'refuse') {
			return { verdict: wrappedResult.verdict, nextFolders }
		}
		if (exe !== null && IN_SHELL_WRAPPERS.has(exe)) {
			nextFolders = wrappedResult.nextFolders
		}
	}

	for (const nested of extractCommandSubstitutions(segment)) {
		for (const folder of nextFolders) {
			const nestedResult = checkCommandState(nested, {
				...ctx,
				workingFolder: folder,
				depth: ctx.depth + 1,
			})
			if (nestedResult.verdict.decision === 'refuse') {
				return { verdict: nestedResult.verdict, nextFolders }
			}
		}
	}

	return { verdict: { decision: 'allow' }, nextFolders }
}

function stripLeadingKeywords(segment: string): string {
	let current = segment.trim()
	while (current.length > 0) {
		const match = current.match(LEADING_CONTROL_FLOW_KEYWORD)
		if (!match) break
		current = current.slice(match[0].length).trimStart()
	}
	return current
}

function checkCommandState(
	command: string,
	ctx: AnalysisContext,
): CommandStep {
	if (ctx.depth > MAX_DEPTH) {
		return {
			verdict: DELETE_KEYWORD_PATTERN.test(command)
				? {
						decision: 'refuse',
						cause:
							'Refused delete command: shell nesting too deep to verify safely.',
						repair: TEMP_ROOT_REPAIR_LINE,
					}
				: { decision: 'allow' },
			nextFolders: [ctx.workingFolder],
		}
	}
	const { tokens, unbalanced } = tokenizeShell(command)
	if (unbalanced) {
		return {
			verdict: DELETE_KEYWORD_PATTERN.test(command)
				? {
						decision: 'refuse',
						cause:
							'Refused delete command: shell syntax could not be parsed safely.',
						repair: TEMP_ROOT_REPAIR_LINE,
					}
				: { decision: 'allow' },
			nextFolders: [ctx.workingFolder],
		}
	}
	let currentFolders: FolderStates = [ctx.workingFolder]
	let orSuccessFolders: readonly WorkingFolder[] = []
	const folderStack: {
		readonly current: FolderStates
		readonly orSuccess: readonly WorkingFolder[]
	}[] = []
	let currentText = ''

	const checkInEveryFolder = (
		segment: string,
	):
		| { readonly kind: 'refused'; readonly verdict: DeleteCheckVerdict }
		| { readonly kind: 'reached'; readonly folders: FolderStates } => {
		const reached: WorkingFolder[] = []
		for (const folder of currentFolders) {
			const step = checkSegment(segment, { ...ctx, workingFolder: folder })
			if (step.verdict.decision === 'refuse') {
				return { kind: 'refused', verdict: step.verdict }
			}
			reached.push(...step.nextFolders)
		}
		const [first = ctx.workingFolder, ...rest] = reached
		return { kind: 'reached', folders: joinFolderStates([first], rest) }
	}

	const runCurrentSegment = (
		followingOp: string | null,
	): DeleteCheckVerdict | null => {
		const normalized = stripLeadingKeywords(currentText)
		currentText = ''
		let reached: FolderStates = currentFolders
		if (normalized.length > 0) {
			const result = checkInEveryFolder(normalized)
			if (result.kind === 'refused') return result.verdict
			reached = result.folders
		}
		if (followingOp === '||') {
			orSuccessFolders = [...orSuccessFolders, ...reached]
			return null
		}
		currentFolders =
			followingOp === '&&'
				? joinFolderStates(reached, orSuccessFolders)
				: joinFolderStates(reached, currentFolders, orSuccessFolders)
		orSuccessFolders = []
		return null
	}

	for (const token of tokens) {
		if (token.type === 'operator') {
			const refused = runCurrentSegment(token.value)
			if (refused !== null) {
				return {
					verdict: refused,
					nextFolders: joinFolderStates(currentFolders, orSuccessFolders),
				}
			}
			if (token.value === '(') {
				folderStack.push({
					current: currentFolders,
					orSuccess: orSuccessFolders,
				})
				orSuccessFolders = []
			} else if (token.value === ')') {
				const outer = folderStack.pop()
				if (outer !== undefined) {
					currentFolders = outer.current
					orSuccessFolders = outer.orSuccess
				}
			}
		} else if (token.type === 'text') {
			currentText += token.value
		}
	}

	const trailingRefusal = runCurrentSegment(null)
	const nextFolders = joinFolderStates(currentFolders, orSuccessFolders)
	if (trailingRefusal !== null) {
		return { verdict: trailingRefusal, nextFolders }
	}
	return { verdict: { decision: 'allow' }, nextFolders }
}

export function checkDeleteCommand(params: {
	readonly command: string
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string | undefined>>
	readonly recordedEntries: readonly LedgerEntry[]
	readonly tempRoots?: readonly string[]
}): DeleteCheckVerdict {
	const tempRoots = params.tempRoots ?? collectTempRoots(params.env)
	const initialFolder: WorkingFolder =
		params.cwd !== null
			? { kind: 'known', cwd: params.cwd, lexicalCwd: params.cwd }
			: UNKNOWN_WORKING_FOLDER
	return checkCommandState(params.command, {
		host: 'local',
		workingFolder: initialFolder,
		env: params.env,
		tempRoots,
		recordedEntries: params.recordedEntries,
		mktempVars: new Map(),
		knownValues: new Map(),
		depth: 0,
	}).verdict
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
