type LexerState =
	| 'normal'
	| 'single-quote'
	| 'double-quote'
	| 'backtick'
	| 'dollar-paren'
	| 'dollar-brace'
	| 'escape'

export type TokenType = 'operator' | 'text' | 'heredoc-body'

export interface Token {
	type: TokenType
	value: string
}

export interface TokenizeResult {
	tokens: Token[]
	unbalanced: boolean
}

export interface ShellParseResult {
	segments: string[]
	unbalanced: boolean
}

export interface CommandWords {
	words: string[]
	cmdIndex: number
	head: string | null
}

export interface GitInvocation {
	subcommand: string
	args: string[]
}

interface PrefixStripResult {
	headIndex: number
	skippedPrefix: boolean
}

interface LexerContext {
	readonly command: string
	readonly length: number
	tokens: Token[]
	state: LexerState
	prevState: LexerState
	depth: number
	parenReturnStack: LexerState[]
	braceReturnStack: LexerState[]
	buf: string
	heredocDelimiter: string | null
	heredocStrip: boolean
	i: number
}

function createLexerContext(command: string): LexerContext {
	return {
		command,
		length: command.length,
		tokens: [],
		state: 'normal',
		prevState: 'normal',
		depth: 0,
		parenReturnStack: [],
		braceReturnStack: [],
		buf: '',
		heredocDelimiter: null,
		heredocStrip: false,
		i: 0,
	}
}

function flushBuf(ctx: LexerContext, type: TokenType = 'text'): void {
	if (ctx.buf.length > 0) {
		ctx.tokens.push({ type, value: ctx.buf })
		ctx.buf = ''
	}
}

function pushOperatorToken(ctx: LexerContext, op: string): void {
	flushBuf(ctx)
	ctx.tokens.push({ type: 'operator', value: op })
}

function tryEnterEscape(
	ctx: LexerContext,
	ch: string,
	fromState: LexerState,
): boolean {
	if (ch !== '\\') return false
	ctx.prevState = fromState
	ctx.state = 'escape'
	ctx.buf += ch
	ctx.i++
	return true
}

function tryStartCommandOrParamExpansion(
	ctx: LexerContext,
	ch: string,
	returnState: LexerState,
): boolean {
	const { command, length } = ctx
	if (ch === '$' && ctx.i + 1 < length && command[ctx.i + 1] === '(') {
		ctx.parenReturnStack.push(returnState)
		ctx.state = 'dollar-paren'
		ctx.depth++
		ctx.buf += '$('
		ctx.i += 2
		return true
	}
	if (ch === '$' && ctx.i + 1 < length && command[ctx.i + 1] === '{') {
		ctx.braceReturnStack.push(returnState)
		ctx.state = 'dollar-brace'
		ctx.depth++
		ctx.buf += '${'
		ctx.i += 2
		return true
	}
	return false
}

function isGroupingBraceBoundary(ch: string | undefined): boolean {
	return (
		ch === undefined ||
		/\s/.test(ch) ||
		ch === ';' ||
		ch === '|' ||
		ch === '&' ||
		ch === '(' ||
		ch === ')'
	)
}

function tryConsumeOperator(ctx: LexerContext, ch: string): boolean {
	const { command, length } = ctx
	if (ch === ';' || ch === '\n' || ch === '(' || ch === ')') {
		pushOperatorToken(ctx, ch)
		ctx.i++
		return true
	}
	if (ch === '{' || ch === '}') {
		const prev = ctx.i > 0 ? command[ctx.i - 1] : undefined
		const next = ctx.i + 1 < length ? command[ctx.i + 1] : undefined
		if (isGroupingBraceBoundary(prev) && isGroupingBraceBoundary(next)) {
			pushOperatorToken(ctx, ch)
			ctx.i++
			return true
		}
	}
	if (ch === '&' && ctx.i + 1 < length && command[ctx.i + 1] === '&') {
		pushOperatorToken(ctx, '&&')
		ctx.i += 2
		return true
	}
	if (ch === '|' && ctx.i + 1 < length && command[ctx.i + 1] === '|') {
		pushOperatorToken(ctx, '||')
		ctx.i += 2
		return true
	}
	if (ch === '|') {
		pushOperatorToken(ctx, '|')
		ctx.i++
		return true
	}
	return false
}

function isHeredocRedirectStart(ctx: LexerContext, ch: string): boolean {
	const { command, length } = ctx
	return (
		ch === '<' &&
		ctx.i + 1 < length &&
		command[ctx.i + 1] === '<' &&
		(ctx.i + 2 >= length || command[ctx.i + 2] !== '<')
	)
}

function readHeredocStripFlag(
	command: string,
	pos: number,
): { pos: number; strip: boolean } {
	if (command[pos] === '-') return { pos: pos + 1, strip: true }
	return { pos, strip: false }
}

function readHeredocDelimiterAt(
	command: string,
	pos: number,
): { delimiter: string; pos: number } {
	const length = command.length
	if (pos < length && (command[pos] === "'" || command[pos] === '"')) {
		const quoteChar = command[pos]
		let p = pos + 1
		let delimiter = ''
		while (p < length && command[p] !== quoteChar) {
			delimiter += command[p]
			p++
		}
		if (p < length) p++
		return { delimiter, pos: p }
	}
	if (pos < length && command[pos] === '\\') {
		let p = pos + 1
		let delimiter = ''
		while (p < length && /\S/.test(command[p] as string)) {
			delimiter += command[p]
			p++
		}
		return { delimiter, pos: p }
	}
	let p = pos
	let delimiter = ''
	while (p < length && /[A-Za-z0-9_]/.test(command[p] as string)) {
		delimiter += command[p]
		p++
	}
	return { delimiter, pos: p }
}

function tryParseHeredocStart(ctx: LexerContext): boolean {
	const { command, length } = ctx
	const { pos: afterStrip, strip } = readHeredocStripFlag(command, ctx.i)
	let pos = afterStrip
	while (pos < length && command[pos] === ' ') pos++
	const { delimiter, pos: afterDelimiter } = readHeredocDelimiterAt(
		command,
		pos,
	)
	if (delimiter.length === 0) return false
	ctx.heredocStrip = strip
	ctx.heredocDelimiter = delimiter
	ctx.i = afterDelimiter
	return true
}

function tryStartHeredocRedirect(ctx: LexerContext, ch: string): boolean {
	if (!isHeredocRedirectStart(ctx, ch)) return false
	ctx.buf += '<<'
	ctx.i += 2

	if (tryParseHeredocStart(ctx)) {
		flushBuf(ctx)

	}

	return true
}

function readHeredocLine(
	command: string,
	i: number,
	strip: boolean,
): { line: string; end: number } {
	const lineStart = i
	let end = i
	while (end < command.length && command[end] !== '\n') end++
	const raw = command.slice(lineStart, end)
	return { line: strip ? raw.replace(/^\t+/, '') : raw, end }
}

function collectHeredocBody(ctx: LexerContext): void {
	const { command, length } = ctx

	let pos = command[ctx.i] === '\n' ? ctx.i + 1 : ctx.i

	let body = ''
	let foundEnd = false
	while (pos < length) {
		const { line, end } = readHeredocLine(command, pos, ctx.heredocStrip)
		if (line.trim() === ctx.heredocDelimiter) {
			foundEnd = true
			pos = end < length ? end + 1 : end 
			break
		}
		body += `${command.slice(pos, end)}\n`
		pos = end < length ? end + 1 : end 
	}

	if (body.length > 0 || foundEnd) {
		ctx.tokens.push({ type: 'heredoc-body', value: body })
	}
	ctx.heredocDelimiter = null
	ctx.i = pos
}

function stepNormalState(ctx: LexerContext): void {
	const ch = ctx.command[ctx.i] ?? ''
	if (tryEnterEscape(ctx, ch, 'normal')) return
	if (ch === "'") {
		ctx.state = 'single-quote'
		ctx.buf += ch
		ctx.i++
		return
	}
	if (ch === '"') {
		ctx.state = 'double-quote'
		ctx.buf += ch
		ctx.i++
		return
	}
	if (ch === '`') {
		ctx.state = 'backtick'
		ctx.buf += ch
		ctx.i++
		return
	}
	if (tryStartCommandOrParamExpansion(ctx, ch, 'normal')) return
	if (tryConsumeOperator(ctx, ch)) return
	if (tryStartHeredocRedirect(ctx, ch)) return
	ctx.buf += ch
	ctx.i++
}

function stepEscapeState(ctx: LexerContext): void {
	ctx.buf += ctx.command[ctx.i]
	ctx.state = ctx.prevState
	ctx.i++
}

function stepSingleQuoteState(ctx: LexerContext): void {
	const ch = ctx.command[ctx.i] ?? ''
	ctx.buf += ch
	if (ch === "'") ctx.state = 'normal'
	ctx.i++
}

function stepDoubleQuoteState(ctx: LexerContext): void {
	const ch = ctx.command[ctx.i] ?? ''
	if (tryEnterEscape(ctx, ch, 'double-quote')) return
	if (tryStartCommandOrParamExpansion(ctx, ch, 'double-quote')) return
	ctx.buf += ch
	if (ch === '"' && ctx.depth === 0) ctx.state = 'normal'
	ctx.i++
}

function stepBacktickState(ctx: LexerContext): void {
	const ch = ctx.command[ctx.i] ?? ''
	ctx.buf += ch
	if (ch === '`') ctx.state = 'normal'
	ctx.i++
}

function handleDollarParenNesting(ctx: LexerContext, ch: string): boolean {
	if (ch === '(') {
		ctx.depth++
		ctx.buf += ch
		ctx.i++
		return true
	}
	if (ch === ')') {
		ctx.depth--
		ctx.buf += ch
		ctx.i++
		if (ctx.depth === 0) {
			ctx.state = ctx.parenReturnStack.pop() ?? 'normal'
		}
		return true
	}
	return false
}

function consumeSingleQuotedIntoBuf(ctx: LexerContext): void {
	const { command, length } = ctx
	ctx.buf += command[ctx.i]
	ctx.i++
	while (ctx.i < length && command[ctx.i] !== "'") {
		ctx.buf += command[ctx.i]
		ctx.i++
	}
	if (ctx.i < length) {
		ctx.buf += command[ctx.i]
		ctx.i++
	}
}

function consumeDoubleQuotedIntoBuf(ctx: LexerContext): void {
	const { command, length } = ctx
	ctx.buf += command[ctx.i]
	ctx.i++
	while (ctx.i < length && command[ctx.i] !== '"') {
		if (command[ctx.i] === '\\') {
			ctx.buf += command[ctx.i]
			ctx.i++
			if (ctx.i < length) {
				ctx.buf += command[ctx.i]
				ctx.i++
			}
		} else {
			ctx.buf += command[ctx.i]
			ctx.i++
		}
	}
	if (ctx.i < length) {
		ctx.buf += command[ctx.i]
		ctx.i++
	}
}

function consumeQuotedHeredocDelimiterIntoBuf(ctx: LexerContext): string {
	const { command, length } = ctx
	const quoteChar = command[ctx.i]!
	let delimiter = ''
	ctx.buf += quoteChar
	ctx.i++
	while (ctx.i < length && command[ctx.i] !== quoteChar) {
		delimiter += command[ctx.i]
		ctx.buf += command[ctx.i]!
		ctx.i++
	}
	if (ctx.i < length) {
		ctx.buf += command[ctx.i]!
		ctx.i++
	}
	return delimiter
}

function consumeEscapedHeredocDelimiterIntoBuf(ctx: LexerContext): string {
	const { command, length } = ctx
	let delimiter = ''
	ctx.buf += command[ctx.i]!
	ctx.i++
	while (ctx.i < length && /\S/.test(command[ctx.i] as string)) {
		delimiter += command[ctx.i]
		ctx.buf += command[ctx.i]!
		ctx.i++
	}
	return delimiter
}

function consumeBareHeredocDelimiterIntoBuf(ctx: LexerContext): string {
	const { command, length } = ctx
	let delimiter = ''
	while (ctx.i < length && /[A-Za-z0-9_]/.test(command[ctx.i] as string)) {
		delimiter += command[ctx.i]
		ctx.buf += command[ctx.i]!
		ctx.i++
	}
	return delimiter
}

function consumeHeredocDelimiterIntoBuf(ctx: LexerContext): {
	delimiter: string
	strip: boolean
} {
	const { command, length } = ctx
	let strip = false

	if (ctx.i < length && command[ctx.i] === '-') {
		strip = true
		ctx.buf += '-'
		ctx.i++
	}

	while (ctx.i < length && command[ctx.i] === ' ') {
		ctx.buf += ' '
		ctx.i++
	}

	if (ctx.i < length && (command[ctx.i] === "'" || command[ctx.i] === '"')) {
		return { delimiter: consumeQuotedHeredocDelimiterIntoBuf(ctx), strip }
	}
	if (ctx.i < length && command[ctx.i] === '\\') {
		return { delimiter: consumeEscapedHeredocDelimiterIntoBuf(ctx), strip }
	}
	return { delimiter: consumeBareHeredocDelimiterIntoBuf(ctx), strip }
}

function consumeHeredocBodyIntoBuf(
	ctx: LexerContext,
	delimiter: string,
	strip: boolean,
): void {
	const { command, length } = ctx

	if (ctx.i < length && command[ctx.i] === '\n') {
		ctx.buf += '\n'
		ctx.i++
	}

	let foundEnd = false
	while (ctx.i < length && !foundEnd) {
		const lineStart = ctx.i
		while (ctx.i < length && command[ctx.i] !== '\n') ctx.i++
		let line = command.slice(lineStart, ctx.i)
		if (strip) {
			line = line.replace(/^\t+/, '')
		}
		ctx.buf += command.slice(lineStart, ctx.i)
		if (line.trim() === delimiter) {
			foundEnd = true
		}
		if (ctx.i < length) {
			ctx.buf += '\n'
			ctx.i++
		}
	}
}

function consumeHeredocInsideSubstitution(ctx: LexerContext): void {
	ctx.buf += '<<'
	ctx.i += 2
	const { delimiter, strip } = consumeHeredocDelimiterIntoBuf(ctx)
	if (delimiter.length > 0) {
		consumeHeredocBodyIntoBuf(ctx, delimiter, strip)
	}
}

function stepDollarParenState(ctx: LexerContext): void {
	const ch = ctx.command[ctx.i] ?? ''
	if (handleDollarParenNesting(ctx, ch)) return
	if (ch === "'") {
		consumeSingleQuotedIntoBuf(ctx)
		return
	}
	if (ch === '"') {
		consumeDoubleQuotedIntoBuf(ctx)
		return
	}
	if (isHeredocRedirectStart(ctx, ch)) {
		consumeHeredocInsideSubstitution(ctx)
		return
	}
	ctx.buf += ch
	ctx.i++
}

function stepDollarBraceState(ctx: LexerContext): void {
	const ch = ctx.command[ctx.i] ?? ''
	if (ch === '{') {
		ctx.depth++
		ctx.buf += ch
		ctx.i++
		return
	}
	if (ch === '}') {
		ctx.depth--
		ctx.buf += ch
		ctx.i++
		if (ctx.depth === 0) {
			ctx.state = ctx.braceReturnStack.pop() ?? 'normal'
		}
		return
	}
	ctx.buf += ch
	ctx.i++
}

const STATE_STEPPERS: Record<LexerState, (ctx: LexerContext) => void> = {
	normal: stepNormalState,
	escape: stepEscapeState,
	'single-quote': stepSingleQuoteState,
	'double-quote': stepDoubleQuoteState,
	backtick: stepBacktickState,
	'dollar-paren': stepDollarParenState,
	'dollar-brace': stepDollarBraceState,
}

export function tokenizeShell(command: string): TokenizeResult {
	const ctx = createLexerContext(command)

	while (ctx.i < ctx.length) {

		if (ctx.heredocDelimiter !== null) {
			collectHeredocBody(ctx)
			continue
		}
		STATE_STEPPERS[ctx.state](ctx)
	}

	flushBuf(ctx)

	const unbalanced =
		ctx.state !== 'normal' || ctx.depth > 0 || ctx.heredocDelimiter !== null

	return { tokens: ctx.tokens, unbalanced }
}

const LEADING_CONTROL_FLOW_KEYWORD =
	/^(?:if|then|elif|else|fi|while|until|do|done|esac|!)(?=\s|$)/

function stripLeadingControlFlowKeywords(segment: string): string {
	let current = segment.trim()
	while (current.length > 0) {
		const match = current.match(LEADING_CONTROL_FLOW_KEYWORD)
		if (!match) break
		current = current.slice(match[0].length).trimStart()
	}
	return current
}

export function splitShellSegments(command: string): ShellParseResult {
	const { tokens, unbalanced } = tokenizeShell(command)
	const segments: string[] = []
	let current = ''

	for (const token of tokens) {
		if (token.type === 'operator') {
			const normalized = stripLeadingControlFlowKeywords(current)
			if (normalized.length > 0) {
				segments.push(normalized)
			}
			current = ''
		} else if (token.type === 'text') {
			current += token.value
		}
	}

	const normalized = stripLeadingControlFlowKeywords(current)
	if (normalized.length > 0) {
		segments.push(normalized)
	}

	return { segments, unbalanced }
}

export function extractCommandHead(segment: string): string | null {
	const trimmed = segment.trim()
	const words = trimmed.split(/\s+/)

	for (const word of words) {

		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue

		return word || null
	}

	return null
}

const ANSI_C_SIMPLE_ESCAPES: Record<string, string> = {
	n: '\n',
	t: '\t',
	r: '\r',
	a: '\x07',
	b: '\b',
	f: '\f',
	v: '\v',
	'\\': '\\',
	"'": "'",
	'"': '"',
}

function parseAnsiCHexEscape(
	body: string,
	i: number,
): { char: string; next: number } | null {
	const hex = body.slice(i + 2, i + 4)
	if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null
	return { char: String.fromCharCode(Number.parseInt(hex, 16)), next: i + 4 }
}

function parseAnsiCOctalEscape(
	body: string,
	i: number,
): { char: string; next: number } | null {
	const leadingDigit = body[i + 1]!
	const octSlice = body.slice(i + 1, i + 5)
	const match = octSlice.match(/^([0-7]{1,4})/)
	if (!match) return null
	const digits = match[1]!.slice(0, leadingDigit === '0' ? 4 : 3)
	return {
		char: String.fromCharCode(Number.parseInt(digits, 8) & 0xff),
		next: i + 1 + digits.length,
	}
}

function parseAnsiCNumericEscape(
	body: string,
	i: number,
): { char: string; next: number } | null {
	const next = body[i + 1]!
	if (next === 'x') return parseAnsiCHexEscape(body, i)
	if (next >= '0' && next <= '7') return parseAnsiCOctalEscape(body, i)
	return null
}

function expandAnsiCEscapes(body: string): string {
	let result = ''
	let i = 0
	while (i < body.length) {
		if (body[i] !== '\\' || i + 1 >= body.length) {
			result += body[i]
			i++
			continue
		}
		const next = body[i + 1]!
		if (Object.hasOwn(ANSI_C_SIMPLE_ESCAPES, next)) {
			result += ANSI_C_SIMPLE_ESCAPES[next]
			i += 2
			continue
		}
		const parsed = parseAnsiCNumericEscape(body, i)
		result += parsed ? parsed.char : body[i]
		i = parsed ? parsed.next : i + 1
	}
	return result
}

function unquoteWord(word: string): string {

	if (word.length >= 3 && word.startsWith("$'") && word.endsWith("'")) {
		return expandAnsiCEscapes(word.slice(2, -1))
	}
	if (word.length >= 2 && word.startsWith("'") && word.endsWith("'")) {
		return word.slice(1, -1)
	}
	if (word.length >= 2 && word.startsWith('"') && word.endsWith('"')) {
		return word.slice(1, -1)
	}

	if (!word.includes("'") && !word.includes('"') && !word.includes('\\')) {
		return word
	}

	return removeMixedQuoting(word)
}

function removeMixedQuoting(word: string): string {
	let out = ''
	let i = 0
	let inSingle = false
	let inDouble = false
	while (i < word.length) {
		const ch = word[i]!
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle
			i++
			continue
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble
			i++
			continue
		}
		if (ch === '\\' && !inSingle && i + 1 < word.length) {
			out += word[i + 1]!
			i += 2
			continue
		}
		out += ch
		i++
	}
	return out
}

interface QuoteScanState {
	inSingle: boolean
	inDouble: boolean
	escaped: boolean
}

function stepQuoteScan(
	state: QuoteScanState,
	ch: string,
	escapesInSingleQuotes: boolean,
): boolean {
	if (state.escaped) {
		state.escaped = false
		return true
	}
	if (ch === '\\' && (escapesInSingleQuotes || !state.inSingle)) {
		state.escaped = true
		return true
	}
	if (ch === "'" && !state.inDouble) {
		state.inSingle = !state.inSingle
		return true
	}
	if (ch === '"' && !state.inSingle) {
		state.inDouble = !state.inDouble
		return true
	}
	return false
}

function consumeCommandSubstitution(
	segment: string,
	start: number,
): number {
	let i = start + 2
	let depth = 1
	const quote: QuoteScanState = {
		inSingle: false,
		inDouble: false,
		escaped: false,
	}

	while (i < segment.length && depth > 0) {
		const ch = segment[i] || ''

		if (stepQuoteScan(quote, ch, false)) {
			i++
			continue
		}

		if (!quote.inSingle && !quote.inDouble) {
			if (ch === '$' && segment[i + 1] === '(') {
				depth++
				i += 2
				continue
			}
			if (ch === ')') {
				depth--
				i++
				continue
			}
		}

		i++
	}

	return i
}

interface WordSpan {
	word: string
	start: number
	end: number
}

interface WordScanState {
	segment: string
	spans: WordSpan[]
	current: string
	wordStart: number
	inSingle: boolean
	inDouble: boolean
	i: number
}

function flushWordSpan(state: WordScanState): void {
	if (state.current.length === 0) return
	const word = unquoteWord(state.current)
	if (word.length > 0) {
		state.spans.push({
			word,
			start: state.wordStart,
			end: state.i,
		})
	}
	state.current = ''
	state.wordStart = -1
}

function stepWordScan(state: WordScanState): void {
	const { segment } = state
	const ch = segment[state.i] || ''

	if (!state.inSingle && !state.inDouble && /\s/.test(ch)) {
		flushWordSpan(state)
		state.i++
		return
	}

	if (state.wordStart === -1) {
		state.wordStart = state.i
	}

	if (!state.inSingle && ch === '\\' && state.i + 1 < segment.length) {
		state.current += segment[state.i + 1]
		state.i += 2
		return
	}

	if (!state.inSingle && ch === '$' && segment[state.i + 1] === '(') {
		const end = consumeCommandSubstitution(segment, state.i)
		state.current += segment.slice(state.i, end)
		state.i = end
		return
	}

	if (ch === "'" && !state.inDouble) {
		state.inSingle = !state.inSingle
		state.current += ch
		state.i++
		return
	}

	if (ch === '"' && !state.inSingle) {
		state.inDouble = !state.inDouble
		state.current += ch
		state.i++
		return
	}

	state.current += ch
	state.i++
}

function splitShellWordsWithSpans(segment: string): WordSpan[] {
	const state: WordScanState = {
		segment,
		spans: [],
		current: '',
		wordStart: -1,
		inSingle: false,
		inDouble: false,
		i: 0,
	}

	while (state.i < segment.length) {
		stepWordScan(state)
	}

	flushWordSpan(state)

	return state.spans
}

export function splitShellWords(segment: string): string[] {
	if (!/['"`$\\]/.test(segment)) {
		return segment.trim().split(/\s+/).filter(Boolean)
	}
	return splitShellWordsWithSpans(segment).map((span) => span.word)
}

function findCommandWordIndex(words: readonly string[]): number {
	for (let i = 0; i < words.length; i++) {
		const word = words[i] || ''
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue
		return i
	}
	return -1
}

export function getCommandWords(segment: string): CommandWords {
	const words = splitShellWords(segment)
	const cmdIndex = findCommandWordIndex(words)

	if (cmdIndex === -1) {
		return { words, cmdIndex: -1, head: null }
	}

	return { words, cmdIndex, head: words[cmdIndex] || null }
}

export function normalizeExecutableName(head: string | null): string | null {
	if (!head) return null
	const normalized = head.replace(/\\/g, '/')
	const base = normalized.split('/').pop() || normalized
	return base.toLowerCase().endsWith('.exe') ? base.slice(0, -4) : base
}

const GIT_OPTIONS_WITH_VALUE = new Set([
	'-C',
	'-c',
	'--git-dir',
	'--work-tree',
	'--namespace',
	'--super-prefix',
	'--config-env',
])

function isWordOption(word: string): boolean {
	return word.startsWith('-')
}

function skipPrefixOptions(
	words: string[],
	start: number,
	takesValue: (word: string) => boolean,
): number {
	let i = start
	while (i < words.length) {
		const word = words[i] || ''
		if (word === '--') return i + 1
		if (!isWordOption(word)) return i
		i += takesValue(word) ? 2 : 1
	}
	return i
}

function skipChrtPriority(words: string[], i: number): number {
	const maybePriority = words[i] || ''
	return /^\d+$/.test(maybePriority) && i + 1 < words.length ? i + 1 : i
}

const TIME_OPTIONS_WITH_VALUE = new Set(['-f', '-o', '--format', '--output'])
const NICE_OPTIONS_WITH_VALUE = new Set(['-n', '--adjustment'])
const SUDO_OPTIONS_WITH_VALUE = new Set([
	'-u',
	'--user',
	'-g',
	'--group',
	'-h',
	'--host',
	'-p',
	'--prompt',
	'-C',
	'--close-from',
	'-r',
	'--role',
	'-t',
	'--type',
	'-T',
	'--command-timeout',
])
const STDBUF_OPTIONS_WITH_VALUE = new Set(['-i', '-o', '-e'])
const SCHED_OPTIONS_WITH_VALUE = new Set([
	'-p',
	'--pid',
	'-c',
	'--class',
	'-n',
	'--classdata',
])

interface PrefixHandler {
	match(head: string): boolean

	skip(words: string[], afterHead: number, head: string): number
}

const PREFIX_HANDLERS: PrefixHandler[] = [
	{
		match: (head) => head === 'command' || head === 'builtin',
		skip: (words, i) => skipPrefixOptions(words, i, () => false),
	},
	{
		match: (head) => head === 'time',
		skip: (words, i) =>
			skipPrefixOptions(words, i, (w) => TIME_OPTIONS_WITH_VALUE.has(w)),
	},
	{
		match: (head) => head === 'nice',
		skip: (words, i) =>
			skipPrefixOptions(words, i, (w) => NICE_OPTIONS_WITH_VALUE.has(w)),
	},
	{
		match: (head) => head === 'nohup' || head === 'chronic',
		skip: (words, i) => ((words[i] || '') === '--' ? i + 1 : i),
	},
	{
		match: (head) => head === 'sudo',
		skip: (words, i) =>
			skipPrefixOptions(words, i, (w) => SUDO_OPTIONS_WITH_VALUE.has(w)),
	},
	{
		match: (head) => head === 'stdbuf',
		skip: (words, i) =>
			skipPrefixOptions(words, i, (w) => STDBUF_OPTIONS_WITH_VALUE.has(w)),
	},
	{
		match: (head) => head === 'chrt' || head === 'ionice' || head === 'setsid',
		skip: (words, i, head) => {
			const afterOptions = skipPrefixOptions(words, i, (w) =>
				SCHED_OPTIONS_WITH_VALUE.has(w),
			)
			return head === 'chrt' ? skipChrtPriority(words, afterOptions) : afterOptions
		},
	},
]

function stripExecutionPrefixes(
	words: string[],
	startIndex: number,
): PrefixStripResult {
	let i = startIndex
	let skippedPrefix = false

	while (i < words.length) {
		const head = normalizeExecutableName(words[i] || null)
		if (!head) break

		const handler = PREFIX_HANDLERS.find((candidate) => candidate.match(head))
		if (!handler) break

		skippedPrefix = true
		i = handler.skip(words, i + 1, head)
	}

	return { headIndex: i, skippedPrefix }
}

export function parseGitInvocation(segment: string): GitInvocation | null {
	const { words, cmdIndex, head } = getCommandWords(segment)
	if (cmdIndex === -1 || !head) return null
	const { headIndex } = stripExecutionPrefixes(words, cmdIndex)
	if (headIndex >= words.length) return null
	if (normalizeExecutableName(words[headIndex] || null) !== 'git') return null

	const i = skipPrefixOptions(words, headIndex + 1, (word) =>
		GIT_OPTIONS_WITH_VALUE.has(word),
	)

	if (i >= words.length) return null

	const subcommand = words[i] || ''
	if (subcommand.length === 0) return null
	return { subcommand, args: words.slice(i + 1) }
}

function consumeBacktickSubstitution(
	segment: string,
	start: number,
): { inner: string; end: number } {
	let j = start + 1
	let inner = ''
	let innerEscaped = false
	while (j < segment.length) {
		const innerCh = segment[j] || ''
		if (innerEscaped) {
			inner += innerCh
			innerEscaped = false
			j++
			continue
		}
		if (innerCh === '\\') {
			innerEscaped = true
			j++
			continue
		}
		if (innerCh === '`') break
		inner += innerCh
		j++
	}
	return { inner: inner.trim(), end: j < segment.length ? j + 1 : j }
}

function consumeDollarParenSubstitution(
	segment: string,
	start: number,
	snippets: string[],
): number {
	const end = consumeCommandSubstitution(segment, start)
	const inner = segment.slice(start + 2, Math.max(start + 2, end - 1)).trim()
	if (inner.length > 0) snippets.push(inner)
	return end
}

export function extractCommandSubstitutions(segment: string): string[] {
	const snippets: string[] = []
	let i = 0
	const quote: QuoteScanState = {
		inSingle: false,
		inDouble: false,
		escaped: false,
	}

	while (i < segment.length) {
		const ch = segment[i] || ''

		if (stepQuoteScan(quote, ch, true)) {
			i++
			continue
		}

		if (!quote.inSingle && ch === '$' && segment[i + 1] === '(') {
			i = consumeDollarParenSubstitution(segment, i, snippets)
			continue
		}

		if (!quote.inSingle && ch === '`') {
			const { inner, end } = consumeBacktickSubstitution(segment, i)
			if (inner.length > 0) snippets.push(inner)
			i = end
			continue
		}

		i++
	}

	return snippets
}

const SHELL_INTERPRETER_HEADS = new Set([
	'sh',
	'bash',
	'zsh',
	'dash',
	'ksh',
	'fish',
	'pwsh',
	'powershell',
])

function extractShellDashCCommand(args: string[]): string | null {
	for (let i = 0; i < args.length - 1; i++) {
		const arg = args[i] || ''
		if (
			arg === '-c' ||
			arg === '--command' ||
			arg === '-Command' ||
			(/^-[A-Za-z]+$/.test(arg) && arg.includes('c'))
		) {
			return args[i + 1] || null
		}
	}
	return null
}

const ENV_OPTIONS_WITH_VALUE = new Set([
	'-u',
	'--unset',
	'-C',
	'--chdir',
	'-a',
	'--argv0',
	'-S',
	'--split-string',
])

function skipEnvOptionsAndAssignments(args: string[]): number {
	let i = 0
	while (i < args.length) {
		const arg = args[i] || ''
		if (arg === '--') return i + 1
		if (
			arg.startsWith('--chdir=') ||
			arg.startsWith('--unset=') ||
			arg.startsWith('--argv0=') ||
			arg.startsWith('--split-string=')
		) {
			i++
			continue
		}
		if (ENV_OPTIONS_WITH_VALUE.has(arg)) {
			i += 2
			continue
		}
		if (arg.startsWith('-')) {
			i++
			continue
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
			i++
			continue
		}
		return i
	}
	return i
}

const XARGS_OPTIONS_WITH_VALUE = new Set([
	'-I',
	'--replace',
	'-n',
	'-L',
	'-P',
	'-s',
	'-d',
	'-E',
	'-e',
])

const EXECUTION_PREFIX_HEADS = new Set([
	'command',
	'builtin',
	'time',
	'nice',
	'nohup',
	'chronic',
	'sudo',
	'stdbuf',
	'chrt',
	'ionice',
	'setsid',
])

function sliceSegmentFromWord(
	segment: string,
	spans: readonly WordSpan[],
	index: number,
): string | null {
	const target = spans[index]
	if (!target) return null
	return segment.slice(target.start).trim() || null
}

function extractExecutionPrefixWrappedCommand(
	segment: string,
	spans: readonly WordSpan[],
	words: string[],
	cmdIndex: number,
): string | null {
	const { headIndex, skippedPrefix } = stripExecutionPrefixes(words, cmdIndex)
	if (!skippedPrefix || headIndex >= spans.length) return null
	return sliceSegmentFromWord(segment, spans, headIndex)
}

export function extractWrappedShellCommand(segment: string): string | null {
	const spans = splitShellWordsWithSpans(segment)
	const words = spans.map((span) => span.word)
	const cmdIndex = findCommandWordIndex(words)
	if (cmdIndex < 0) return null
	const head = words[cmdIndex] || null
	const normalizedHead = normalizeExecutableName(head)
	const args = words.slice(cmdIndex + 1)

	if (normalizedHead !== null && SHELL_INTERPRETER_HEADS.has(normalizedHead)) {
		return extractShellDashCCommand(args)
	}

	if (normalizedHead === 'eval') {
		return args.join(' ').trim() || null
	}

	if (normalizedHead === 'env') {
		const nextArgIndex = skipEnvOptionsAndAssignments(args)
		return sliceSegmentFromWord(segment, spans, cmdIndex + 1 + nextArgIndex)
	}

	if (normalizedHead === 'xargs') {
		const nextArgIndex = skipPrefixOptions(args, 0, (arg) =>
			XARGS_OPTIONS_WITH_VALUE.has(arg),
		)
		return sliceSegmentFromWord(segment, spans, cmdIndex + 1 + nextArgIndex)
	}

	if (normalizedHead !== null && EXECUTION_PREFIX_HEADS.has(normalizedHead)) {
		return extractExecutionPrefixWrappedCommand(segment, spans, words, cmdIndex)
	}

	return null
}
