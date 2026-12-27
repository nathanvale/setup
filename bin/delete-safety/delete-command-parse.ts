import { normalizeExecutableName } from '../git-safety/shell-tokenizer'
import type { DeleteTargetMode } from './delete-target-policy'

export const DELETE_EXECUTABLES = new Set(['rm', 'rmdir', 'trash', 'unlink'])
export const SHELL_INTERPRETER_HEADS = new Set([
	'sh',
	'bash',
	'zsh',
	'dash',
	'ksh',
	'fish',
	'pwsh',
	'powershell',
])
export const DELETE_KEYWORD_PATTERN =
	/\b(?:rm|rmdir|trash|unlink|find|xargs|ssh)\b/

const FIND_EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir'])
const STANDALONE_REDIRECTION_PATTERN =
	/^(?:\d*|&)?(?:>>?|<<?|<&|>&|<>|>\||<<<)$/
const ATTACHED_REDIRECTION_PATTERN =
	/^(?:\d*|&)?(?:>>?|<<?|<&|>&|<>|>\||<<<).+$/
const FIND_WRAPPER_OPTIONS_WITH_VALUE: Readonly<
	Record<string, ReadonlySet<string>>
> = {
	env: new Set([
		'-u',
		'--unset',
		'-C',
		'--chdir',
		'-a',
		'--argv0',
		'-S',
		'--split-string',
	]),
	sudo: new Set([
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
		'-D',
		'--chdir',
	]),
	timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
	exec: new Set(['-a']),
	time: new Set(['-f', '-o', '--format', '--output']),
	nice: new Set(['-n', '--adjustment']),
	stdbuf: new Set(['-i', '-o', '-e']),
	chrt: new Set(['-p', '--pid', '-c', '--class', '-n', '--classdata']),
	ionice: new Set(['-p', '--pid', '-c', '--class', '-n', '--classdata']),
	setsid: new Set(['-p', '--pid', '-c', '--class', '-n', '--classdata']),
	command: new Set(),
	builtin: new Set(),
	nohup: new Set(),
	chronic: new Set(),
}

export function stripRedirectionTokens(
	args: readonly string[],
): readonly string[] {
	const cleaned: string[] = []
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? ''
		if (STANDALONE_REDIRECTION_PATTERN.test(arg)) {
			i++
			continue
		}
		if (ATTACHED_REDIRECTION_PATTERN.test(arg)) continue
		cleaned.push(arg)
	}
	return cleaned
}

export function extractCdTarget(args: readonly string[]): string | null {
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

export function resolveDeleteMode(
	exe: string,
	args: readonly string[],
): DeleteTargetMode {
	if (exe === 'unlink') return 'file-only'
	if (exe === 'rmdir') return 'empty-folder-only'
	if (exe !== 'rm') return 'recursive-or-directory'
	for (const arg of args) {
		if (arg === '--') break
		if (arg === '--recursive' || arg === '--dir') {
			return 'recursive-or-directory'
		}
		if (/^-[A-Za-z]+$/.test(arg) && /[rRd]/.test(arg)) {
			return 'recursive-or-directory'
		}
	}
	return 'file-only'
}

export function extractWrapperChdirTarget(
	exe: 'env' | 'sudo',
	args: readonly string[],
): string | null {
	const shortFlag = exe === 'env' ? '-C' : '-D'
	const optionsWithValue = FIND_WRAPPER_OPTIONS_WITH_VALUE[exe] ?? new Set()
	let i = 0
	while (i < args.length) {
		const arg = args[i] ?? ''
		if (arg === '--') return null
		if (arg === shortFlag || arg === '--chdir') {
			return args[i + 1] ?? null
		}
		if (arg.startsWith('--chdir=')) {
			return arg.slice('--chdir='.length)
		}
		if (arg.startsWith(shortFlag) && arg.length > 2) {
			return arg.slice(2)
		}
		if (optionsWithValue.has(arg)) {
			i += 2
			continue
		}
		if (arg.startsWith('-')) {
			i++
			continue
		}
		if (exe === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
			i++
			continue
		}
		return null
	}
	return null
}

export function collectPositionalTargets(
	args: readonly string[],
): readonly string[] {
	const cleaned = stripRedirectionTokens(args)
	const targets: string[] = []
	let afterDoubleDash = false
	for (const arg of cleaned) {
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

function unwrapFindExecTokens(tokens: readonly string[]): {
	readonly exe: string | null
	readonly args: readonly string[]
} {
	let index = 0
	while (index < tokens.length) {
		const token = tokens[index] ?? ''
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			index++
			continue
		}
		const head = normalizeExecutableName(token)
		if (head === null || !(head in FIND_WRAPPER_OPTIONS_WITH_VALUE)) {
			return { exe: head, args: tokens.slice(index + 1) }
		}
		const optsWithValue = FIND_WRAPPER_OPTIONS_WITH_VALUE[head]!
		index++
		while (index < tokens.length) {
			const opt = tokens[index] ?? ''
			if (opt === '--') {
				index++
				break
			}
			if (head === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
				index++
				continue
			}
			if (!opt.startsWith('-')) break
			index += optsWithValue.has(opt) ? 2 : 1
		}
		if (head === 'timeout' && index + 1 < tokens.length) {
			index++
		}
	}
	return { exe: null, args: [] }
}

function extractInlineShellScript(args: readonly string[]): string | null {
	for (let i = 0; i < args.length - 1; i++) {
		const arg = args[i] ?? ''
		if (
			arg === '-c' ||
			arg === '--command' ||
			arg === '-Command' ||
			(/^-[A-Za-z]+$/.test(arg) && arg.includes('c'))
		) {
			return args[i + 1] ?? null
		}
	}
	return null
}

export function resolveFindDeleteMode(
	args: readonly string[],
): DeleteTargetMode {
	let deleteMode: DeleteTargetMode = 'recursive-or-directory'
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? ''
		if (arg === '-H' || arg === '-L') {
			deleteMode = 'recursive-following-links'
		} else if (arg === '-P') {
			deleteMode = 'recursive-or-directory'
		} else if (arg === '-D') {
			i++
		} else if (!/^-O\d*$/.test(arg)) {
			break
		}
	}
	return deleteMode
}

function collectFindSearchRoots(args: readonly string[]): readonly string[] {
	let rootStart = 0
	let seenDoubleDash = false
	while (rootStart < args.length) {
		const arg = args[rootStart] ?? ''
		if (arg === '--') {
			rootStart++
			seenDoubleDash = true
			break
		}
		if (arg === '-H' || arg === '-L' || arg === '-P' || /^-O\d*$/.test(arg)) {
			rootStart++
			continue
		}
		if (arg === '-D') {
			rootStart += 2
			continue
		}
		break
	}
	const searchRoots: string[] = []
	for (let i = rootStart; i < args.length; i++) {
		const arg = args[i] ?? ''
		if (
			(!seenDoubleDash && arg.startsWith('-')) ||
			arg === '!' ||
			arg === '(' ||
			arg === ')' ||
			arg === ','
		) {
			break
		}
		if (seenDoubleDash && arg.startsWith('-') && searchRoots.length > 0) {
			break
		}
		searchRoots.push(arg)
	}
	return searchRoots.length > 0 ? searchRoots : ['.']
}

export interface FindDeletePlan {
	readonly targets: readonly string[]
	readonly inlineScripts: readonly string[]
}

export function planFindDelete(rawArgs: readonly string[]): FindDeletePlan {
	const args = stripRedirectionTokens(rawArgs)
	let isDeleting = false
	const actionTargets: string[] = []
	const inlineScripts: string[] = []
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? ''
		if (arg === '-delete') {
			isDeleting = true
			continue
		}
		if (FIND_EXEC_FLAGS.has(arg)) {
			const { actionArgs, nextIndex } = collectFindExecActionArgs(args, i + 1)
			const unwrapped = unwrapFindExecTokens(actionArgs)
			if (unwrapped.exe !== null && DELETE_EXECUTABLES.has(unwrapped.exe)) {
				isDeleting = true
				for (const target of collectPositionalTargets(unwrapped.args)) {
					if (target !== '{}') {
						actionTargets.push(target)
					}
				}
			} else if (
				unwrapped.exe !== null &&
				SHELL_INTERPRETER_HEADS.has(unwrapped.exe)
			) {
				const script = extractInlineShellScript(unwrapped.args)
				if (script !== null) {
					inlineScripts.push(script)
					if (DELETE_KEYWORD_PATTERN.test(script)) {
						isDeleting = true
					}
				}
			}
			i = nextIndex
		}
	}
	if (!isDeleting) {
		return { targets: [], inlineScripts }
	}
	const roots = collectFindSearchRoots(args)
	return { targets: [...actionTargets, ...roots], inlineScripts }
}
