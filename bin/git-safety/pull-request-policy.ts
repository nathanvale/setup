import {
	GH_GLOBAL_OPTIONS_WITH_VALUE,
	PULL_REQUEST_POLICY_RULES,
	type PullRequestPolicyRule,
} from './git-policy'
import {
	extractCommandSubstitutions,
	extractWrappedShellCommand,
	getCommandWords,
	normalizeExecutableName,
	splitShellSegments,
	type Token,
	tokenizeShell,
} from './shell-tokenizer'

export interface GhInvocation {
	readonly args: readonly string[]
}

export type ShellFunctionMap = ReadonlyMap<string, readonly string[]>

const MAX_WRAPPER_DEPTH = 4
const SHELL_FUNCTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/

function skipTriviaTokens(
	tokens: readonly Token[],
	start: number,
	includeNewlines: boolean,
): number {
	let index = start
	while (index < tokens.length) {
		const token = tokens[index]
		const isBlankText =
			token?.type === 'text' && token.value.trim().length === 0
		const isNewlineOp =
			includeNewlines && token?.type === 'operator' && token.value === '\n'
		if (isBlankText || isNewlineOp) {
			index++
			continue
		}
		break
	}
	return index
}

function parseFunctionHeaderName(
	rawText: string,
): { name: string; hasKeyword: boolean } | null {
	const [normalized] = splitShellSegments(rawText).segments
	if (!normalized) return null
	const parts = normalized.split(/\s+/).filter(Boolean)
	if (parts.length === 1 && SHELL_FUNCTION_NAME_PATTERN.test(parts[0] ?? '')) {
		return { name: parts[0]!, hasKeyword: false }
	}
	if (
		parts.length === 2 &&
		parts[0] === 'function' &&
		SHELL_FUNCTION_NAME_PATTERN.test(parts[1] ?? '')
	) {
		return { name: parts[1]!, hasKeyword: true }
	}
	return null
}

function findMatchingGroupEnd(
	tokens: readonly Token[],
	openIndex: number,
	openOp: string,
	closeOp: string,
): number {
	let depth = 1
	for (let i = openIndex + 1; i < tokens.length; i++) {
		const token = tokens[i]
		if (token?.type !== 'operator') continue
		if (token.value === openOp) depth++
		if (token.value === closeOp) {
			depth--
			if (depth === 0) return i
		}
	}
	return -1
}

function tryConsumeFunctionDefinition(
	tokens: readonly Token[],
	start: number,
): { name: string; bodySegments: string[]; nextIndex: number } | null {
	const token = tokens[start]
	if (token?.type !== 'text') return null
	const header = parseFunctionHeaderName(token.value)
	if (!header) return null

	let cursor = skipTriviaTokens(tokens, start + 1, false)
	const hasParens =
		tokens[cursor]?.type === 'operator' && tokens[cursor]?.value === '('
	if (hasParens) {
		cursor = skipTriviaTokens(tokens, cursor + 1, false)
		if (tokens[cursor]?.type !== 'operator' || tokens[cursor]?.value !== ')') {
			return null
		}
		cursor++
	} else if (!header.hasKeyword) {
		return null
	}

	cursor = skipTriviaTokens(tokens, cursor, true)
	const openToken = tokens[cursor]
	if (
		openToken?.type !== 'operator' ||
		(openToken.value !== '{' && openToken.value !== '(')
	) {
		return null
	}
	const closeOp = openToken.value === '{' ? '}' : ')'
	const closeIndex = findMatchingGroupEnd(
		tokens,
		cursor,
		openToken.value,
		closeOp,
	)
	if (closeIndex < 0) return null

	const bodyText = tokens
		.slice(cursor + 1, closeIndex)
		.map((entry) => entry.value)
		.join('')
	const bodySegments = splitShellSegments(bodyText).segments
	return { name: header.name, bodySegments, nextIndex: closeIndex + 1 }
}

export function extractShellFunctions(command: string): ShellFunctionMap {
	const { tokens, unbalanced } = tokenizeShell(command)
	const functions = new Map<string, readonly string[]>()
	if (unbalanced) return functions

	let i = 0
	while (i < tokens.length) {
		const def = tryConsumeFunctionDefinition(tokens, i)
		if (def) {
			functions.set(def.name, def.bodySegments)
			i = def.nextIndex
			continue
		}
		i++
	}

	return functions
}

export function mergeShellFunctions(
	outer: ShellFunctionMap,
	inner: ShellFunctionMap,
): ShellFunctionMap {
	if (inner.size === 0) return outer
	if (outer.size === 0) return inner
	return new Map([...outer, ...inner])
}

function unwrapPrefixSegments(segment: string, depth: number): string {
	let current = segment
	let remaining = MAX_WRAPPER_DEPTH - depth
	while (remaining > 0) {
		const wrapped = extractWrappedShellCommand(current)
		if (!wrapped) break
		current = wrapped
		remaining--
	}
	return current
}

function expandShellFunctionWords(
	bodySegment: string,
	callArgs: readonly string[],
	depth: number,
): string[] {
	const unwrapped = unwrapPrefixSegments(bodySegment, depth)
	const { words, cmdIndex } = getCommandWords(unwrapped)
	if (cmdIndex === -1) return []
	const expanded: string[] = []
	for (const word of words.slice(cmdIndex)) {
		if (word === '$@' || word === '$*' || word === '${@}' || word === '${*}') {
			expanded.push(...callArgs)
			continue
		}
		const positionalMatch = word.match(/^\$(?:\{(\d+)\}|(\d+))$/)
		if (positionalMatch) {
			const rawIndex = positionalMatch[1] ?? positionalMatch[2] ?? ''
			const argIndex = Number.parseInt(rawIndex, 10) - 1
			const replacement = argIndex >= 0 ? callArgs[argIndex] : undefined
			if (replacement !== undefined) expanded.push(replacement)
			continue
		}
		expanded.push(word)
	}
	return expanded
}

function parseGhInvocationFromCommandWords(
	words: readonly string[],
	cmdIndex: number,
): GhInvocation | null {
	if (cmdIndex < 0 || cmdIndex >= words.length) return null
	const head = normalizeExecutableName(words[cmdIndex] || null)
	if (head === 'gh') {
		return { args: words.slice(cmdIndex + 1) }
	}
	if (head === 'ghh') {
		if (words[cmdIndex + 1] !== 'exec') return null
		const dashIndex = words.indexOf('--', cmdIndex + 2)
		if (dashIndex === -1) return null
		return { args: words.slice(dashIndex + 1) }
	}
	return null
}

export function parseGhInvocation(segment: string): GhInvocation | null {
	const unwrapped = unwrapPrefixSegments(segment, 0)
	const { words, cmdIndex } = getCommandWords(unwrapped)
	return parseGhInvocationFromCommandWords(words, cmdIndex)
}

function skipGhGlobalOptions(args: readonly string[], start: number): number {
	let i = start
	while (i < args.length) {
		const word = args[i] ?? ''
		if (word === '--' || !word.startsWith('-')) return i
		i += GH_GLOBAL_OPTIONS_WITH_VALUE.has(word) ? 2 : 1
	}
	return i
}

function parseGhPullRequestAction(
	args: readonly string[],
): { action: string; actionArgs: readonly string[] } | null {
	const prIndex = skipGhGlobalOptions(args, 0)
	if (args[prIndex] !== 'pr') return null

	const preActionFlags: string[] = []
	let i = prIndex + 1
	while (i < args.length) {
		const word = args[i] ?? ''
		if (word === '--') return null
		if (!word.startsWith('-')) {
			return {
				action: word,
				actionArgs: [...preActionFlags, ...args.slice(i + 1)],
			}
		}
		preActionFlags.push(word)
		if (GH_GLOBAL_OPTIONS_WITH_VALUE.has(word) && i + 1 < args.length) {
			preActionFlags.push(args[i + 1] ?? '')
			i += 2
			continue
		}
		i++
	}
	return null
}

function parseBooleanFlagValue(rawValue: string): boolean {
	const normalized = rawValue.trim().toLowerCase()
	return normalized !== 'false' && normalized !== '0' && normalized !== 'f'
}

function matchLongPullRequestFlag(
	arg: string,
	rule: PullRequestPolicyRule,
): boolean | undefined {
	for (const longFlag of rule.longFlags) {
		if (arg === longFlag) return true
		if (arg.startsWith(`${longFlag}=`)) {
			return parseBooleanFlagValue(arg.slice(longFlag.length + 1))
		}
	}
	return undefined
}

function scanShortFlagCluster(
	arg: string,
	rule: PullRequestPolicyRule,
): { enabled: boolean; consumesNext: boolean } {
	let enabled = false
	for (let c = 1; c < arg.length; c++) {
		const flagChar = arg[c] ?? ''
		if (rule.optionsWithValue.has(`-${flagChar}`)) {
			return { enabled, consumesNext: c === arg.length - 1 }
		}
		if (rule.shortFlags.includes(flagChar)) {
			enabled = true
		}
	}
	return { enabled, consumesNext: false }
}

function matchesPullRequestPolicyRule(
	actionArgs: readonly string[],
	rule: PullRequestPolicyRule,
): boolean {
	let matched = false
	for (let i = 0; i < actionArgs.length; i++) {
		const arg = actionArgs[i] ?? ''
		if (arg === '--') break
		if (arg.startsWith('--')) {
			const longMatch = matchLongPullRequestFlag(arg, rule)
			if (longMatch !== undefined) {
				matched = longMatch
			} else if (rule.optionsWithValue.has(arg)) {
				i++
			}
			continue
		}
		if (arg.startsWith('-') && arg.length > 1) {
			const cluster = scanShortFlagCluster(arg, rule)
			if (cluster.enabled) matched = true
			if (cluster.consumesNext) i++
		}
	}
	return matched
}

function matchGhPullRequestPolicy(
	ghArgs: readonly string[],
): PullRequestPolicyRule | undefined {
	const parsed = parseGhPullRequestAction(ghArgs)
	if (!parsed) return undefined
	return PULL_REQUEST_POLICY_RULES.find(
		(rule) =>
			rule.action === parsed.action &&
			matchesPullRequestPolicyRule(parsed.actionArgs, rule),
	)
}

function findPullRequestRuleForWords(
	words: readonly string[],
	cmdIndex: number,
	depth: number,
	functions: ShellFunctionMap,
): PullRequestPolicyRule | undefined {
	if (depth > MAX_WRAPPER_DEPTH || cmdIndex < 0 || cmdIndex >= words.length) {
		return undefined
	}
	const directGh = parseGhInvocationFromCommandWords(words, cmdIndex)
	if (directGh) {
		return matchGhPullRequestPolicy(directGh.args)
	}
	const head = words[cmdIndex] ?? ''
	const bodySegments = functions.get(head)
	if (!bodySegments) return undefined

	const callArgs = words.slice(cmdIndex + 1)
	for (const bodySegment of bodySegments) {
		const expanded = expandShellFunctionWords(bodySegment, callArgs, depth)
		const matched = findPullRequestRuleForWords(
			expanded,
			0,
			depth + 1,
			functions,
		)
		if (matched) return matched
	}
	return undefined
}

export function findPullRequestRuleForSegment(
	segment: string,
	depth: number,
	functions: ShellFunctionMap,
): PullRequestPolicyRule | undefined {
	const unwrapped = unwrapPrefixSegments(segment, depth)
	const { words, cmdIndex } = getCommandWords(unwrapped)
	return findPullRequestRuleForWords(words, cmdIndex, depth, functions)
}

function findPullRequestRuleInCommand(
	command: string,
	depth: number,
	inheritedFunctions: ShellFunctionMap,
): PullRequestPolicyRule | undefined {
	if (depth > MAX_WRAPPER_DEPTH) return undefined
	const split = splitShellSegments(command)
	if (split.unbalanced) return undefined
	const functions = mergeShellFunctions(
		inheritedFunctions,
		extractShellFunctions(command),
	)
	return findPullRequestRuleInSegments(split.segments, depth, functions)
}

export function findPullRequestRuleInSegments(
	segments: readonly string[],
	depth: number,
	functions: ShellFunctionMap,
): PullRequestPolicyRule | undefined {
	if (depth > MAX_WRAPPER_DEPTH) return undefined
	for (const segment of segments) {
		const direct = findPullRequestRuleForSegment(segment, depth, functions)
		if (direct) return direct

		const wrapped = extractWrappedShellCommand(segment)
		if (wrapped) {
			const wrappedRule = findPullRequestRuleInCommand(
				wrapped,
				depth + 1,
				functions,
			)
			if (wrappedRule) return wrappedRule
		}

		for (const nested of extractCommandSubstitutions(segment)) {
			const nestedRule = findPullRequestRuleInCommand(
				nested,
				depth + 1,
				functions,
			)
			if (nestedRule) return nestedRule
		}
	}
	return undefined
}
