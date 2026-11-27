import { existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { PROTECTED_BRANCHES } from './git-policy'
import { getCurrentBranch, runGit } from './git-utils'
import {
	extractCommandSubstitutions,
	extractWrappedShellCommand,
	type GitInvocation,
	getCommandWords,
	normalizeExecutableName,
	parseGitInvocation,
	splitShellSegments,
	splitShellWords,
} from './shell-tokenizer'

export type HookHarness = 'claude-or-codex' | 'antigravity'

interface ParsedHookInput {
	readonly harness: HookHarness
	readonly kind: 'shell' | 'file' | 'other'
	readonly command?: string | undefined
	readonly filePath?: string | undefined
	readonly cwd?: string | undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseAntigravityInput(
	value: Record<string, unknown>,
): ParsedHookInput | null {
	const toolCall = value.toolCall
	if (!isPlainRecord(toolCall)) return null
	if (typeof toolCall.name !== 'string') return null
	const cwd = value.cwd
	if (cwd !== undefined && typeof cwd !== 'string') return null
	if (toolCall.name !== 'run_command') {
		return { harness: 'antigravity', kind: 'other', cwd }
	}
	const args = toolCall.args
	if (!isPlainRecord(args) || typeof args.CommandLine !== 'string') {
		return { harness: 'antigravity', kind: 'other', cwd }
	}
	return {
		harness: 'antigravity',
		kind: 'shell',
		command: args.CommandLine,
		cwd,
	}
}

function parseClaudeOrCodexInput(
	value: Record<string, unknown>,
): ParsedHookInput | null {
	if (typeof value.tool_name !== 'string') return null
	const toolInput = value.tool_input
	if (toolInput !== undefined && !isPlainRecord(toolInput)) return null
	const cwd = value.cwd
	if (cwd !== undefined && typeof cwd !== 'string') return null
	if (value.tool_name === 'Bash') {
		const command = toolInput?.command
		if (typeof command !== 'string') {
			return { harness: 'claude-or-codex', kind: 'other', cwd }
		}
		return { harness: 'claude-or-codex', kind: 'shell', command, cwd }
	}
	if (value.tool_name === 'Write' || value.tool_name === 'Edit') {
		const filePath = toolInput?.file_path
		if (typeof filePath !== 'string') {
			return { harness: 'claude-or-codex', kind: 'other', cwd }
		}
		return { harness: 'claude-or-codex', kind: 'file', filePath, cwd }
	}
	return { harness: 'claude-or-codex', kind: 'other', cwd }
}

export function parseHookInput(value: unknown): ParsedHookInput | null {
	if (!isPlainRecord(value)) return null
	if (Object.hasOwn(value, 'toolCall')) {
		return parseAntigravityInput(value)
	}
	return parseClaudeOrCodexInput(value)
}

const ANTIGRAVITY_PAYLOAD_KEYS = [
	'toolCall',
	'hookEventName',
	'conversationId',
	'workspacePaths',
] as const

function detectHarnessFromValue(value: unknown): HookHarness {
	if (!isPlainRecord(value)) return 'claude-or-codex'
	if (ANTIGRAVITY_PAYLOAD_KEYS.some((key) => Object.hasOwn(value, key))) {
		return 'antigravity'
	}
	return 'claude-or-codex'
}

function detectHarnessFromRawText(rawText: string): HookHarness {
	if (
		/"(?:toolCall|hookEventName|conversationId|workspacePaths)"\s*:/.test(
			rawText,
		)
	) {
		return 'antigravity'
	}
	return 'claude-or-codex'
}

interface PreToolUseDenyHookSpecificOutput {
	hookEventName: 'PreToolUse'
	permissionDecision: 'deny'
	permissionDecisionReason?: string
}

interface PreToolUseWarningHookSpecificOutput {
	hookEventName: 'PreToolUse'
	additionalContext: string
}

export type GitSafetyMode = 'strict' | 'commit-guard' | 'advisory' | 'narrow'

export function getGitSafetyMode(
	env: Record<string, string | undefined> = process.env,
): GitSafetyMode {
	const raw = (env.CLAUDE_GIT_SAFETY_MODE || '').trim().toLowerCase()
	if (raw === 'commit-guard') return 'commit-guard'
	if (raw === 'advisory') return 'advisory'
	if (raw === 'narrow') return 'narrow'
	return 'strict'
}

function stepGitDashCOption(
	words: string[],
	i: number,
	resolvedCwd: string | null,
	fallbackCwd: string,
): { resolvedCwd: string | null; nextIndex: number } {
	const word = words[i] || ''
	if (word === '-C' && i + 1 < words.length) {
		const target = words[i + 1] || ''
		return {
			resolvedCwd: resolve(resolvedCwd ?? fallbackCwd, target),
			nextIndex: i + 2,
		}
	}

	if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(word)) {
		return { resolvedCwd, nextIndex: i + 2 }
	}
	return { resolvedCwd, nextIndex: i + 1 }
}

function findGitDashCCwd(segment: string, fallbackCwd: string): string | null {
	const words = splitShellWords(segment)
	const gitIdx = words.findIndex(
		(word) => normalizeExecutableName(word || null) === 'git',
	)
	if (gitIdx === -1) return null

	let resolvedCwd: string | null = null
	let i = gitIdx + 1
	while (i < words.length) {
		const word = words[i] || ''
		if (!word.startsWith('-') || word === '--') break 

		const step = stepGitDashCOption(words, i, resolvedCwd, fallbackCwd)
		resolvedCwd = step.resolvedCwd
		i = step.nextIndex
	}

	return resolvedCwd
}

function findCdTargetBeforeGit(
	segments: string[],
	fallbackCwd: string,
): string | null {
	for (let s = 0; s < segments.length; s++) {
		const segment = segments[s] || ''
		const words = splitShellWords(segment)
		if (words.length < 2) continue

		const head = words[0] || ''
		if (head !== 'cd') continue

		const target = words[words.length - 1] || ''
		if (target.startsWith('-')) continue

		const hasLaterGit = segments
			.slice(s + 1)
			.some((seg) => parseGitInvocation(seg) !== null)
		if (hasLaterGit) return resolve(fallbackCwd, target)
	}
	return null
}

export function resolveEffectiveGitCwd(
	command: string,
	fallbackCwd: string,
): string {
	const { segments } = splitShellSegments(command)

	for (const segment of segments) {
		if (!parseGitInvocation(segment)) continue
		const resolvedCwd = findGitDashCCwd(segment, fallbackCwd)
		if (resolvedCwd) return resolvedCwd
	}

	return findCdTargetBeforeGit(segments, fallbackCwd) ?? fallbackCwd
}

const WIP_MESSAGE_PATTERNS = [/chore\(wip\):/, /wip:/i]

const PROTECTED_FILE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
	{
		pattern: /\.env($|[./\\])/,
		reason: '.env files may contain secrets.',
	},
	{
		pattern: /credentials/,
		reason: 'Credential files should not be modified by agents.',
	},
	{
		pattern: /\.git([/\\]|$)/,
		reason: 'Direct .git directory modifications are dangerous.',
	},
]

function collectShortFlags(args: string[]): string {
	return args
		.filter((arg) => /^-[A-Za-z]+$/.test(arg))
		.map((arg) => arg.slice(1))
		.join('')
}

function hasLongFlag(args: string[], flag: string): boolean {
	return args.some((arg) => arg === flag)
}

function hasShortFlag(args: string[], flag: string): boolean {
	return collectShortFlags(args).includes(flag)
}

function hasLongFlagPrefix(args: string[], prefix: string): boolean {
	return args.some((arg) => arg.startsWith(prefix))
}

function hasHereScriptRedirection(segment: string): boolean {
	return /(^|[\s;|&])<<<?/.test(segment)
}

const INLINE_EXEC_FLAGS: ReadonlyMap<string, readonly string[]> = new Map([
	['python', ['-c']],
	['python3', ['-c']],
	['node', ['-e', '--eval']],
	['ruby', ['-e']],
	['perl', ['-e']],
	['php', ['-r']],
	['lua', ['-e']],
])

function getInlineExecScript(
	normalizedHead: string | null,
	args: string[],
): string | null {
	if (!normalizedHead) return null
	const flags = INLINE_EXEC_FLAGS.get(normalizedHead)
	if (!flags) return null
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] || ''
		if (flags.includes(arg)) return args[i + 1] || ''
		for (const flag of flags) {
			if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
		}
	}
	return null
}

function extractCommitMessages(args: string[]): string[] {
	const messages: string[] = []
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] || ''
		if (arg === '-m' || arg === '--message') {
			const value = args[i + 1]
			if (value) messages.push(value)
			i++
			continue
		}
		if (arg.startsWith('--message=')) {
			messages.push(arg.slice('--message='.length))
			continue
		}
		if (arg.startsWith('-m') && arg.length > 2) {
			messages.push(arg.slice(2))
		}
	}
	return messages
}

function hasForceFlag(args: string[]): boolean {
	return hasLongFlag(args, '--force') || hasShortFlag(args, 'f')
}

function hasRecursiveForceRmArgs(args: string[]): boolean {
	const hasRecursive =
		hasLongFlag(args, '--recursive') || hasShortFlag(args, 'r')
	const hasForce = hasLongFlag(args, '--force') || hasShortFlag(args, 'f')
	return hasRecursive && hasForce
}

function normalizeBranchRef(ref: string): string {
	let value = ref.trim()
	if (value.startsWith('+')) value = value.slice(1)
	if (value.startsWith('refs/heads/')) value = value.slice('refs/heads/'.length)
	return value
}

function isProtectedBranchRef(ref: string): boolean {
	const normalized = normalizeBranchRef(ref)
	return PROTECTED_BRANCHES.includes(normalized)
}

function isProtectedBranchLike(ref: string): boolean {
	const normalized = normalizeBranchRef(ref)
	if (PROTECTED_BRANCHES.includes(normalized)) return true
	const maybeRemoteQualified = normalized.split('/').pop() ?? ''
	return PROTECTED_BRANCHES.includes(maybeRemoteQualified)
}

function getPushRefspecArgs(args: string[]): string[] {
	const nonFlagArgs = args.filter((a) => !a.startsWith('-'))
	if (nonFlagArgs.length <= 0) return []

	if (nonFlagArgs.length === 1) {
		const only = nonFlagArgs[0] ?? ''
		const looksLikeRefspec =
			only.includes(':') ||
			only.startsWith('refs/heads/') ||
			PROTECTED_BRANCHES.includes(normalizeBranchRef(only))
		return looksLikeRefspec ? [only] : []
	}

	return nonFlagArgs.slice(1)
}

function getPushDeleteTargets(args: string[], refspecArgs: string[]): string[] {
	const optionTargets = args
		.filter((arg) => arg.startsWith('--delete='))
		.map((arg) => arg.slice('--delete='.length))
		.filter(Boolean)
	return [...refspecArgs, ...optionTargets]
}

export function checkCommand(command: string): {
	blocked: boolean
	reason?: string
	segments: string[]
} {
	const { segments, unbalanced } = splitShellSegments(command)
	if (unbalanced) {
		return {
			blocked: true,
			reason:
				'Unbalanced shell input detected. Refusing to run safety checks on ambiguous command.',
			segments,
		}
	}
	const result = checkParsedSegments(segments, 0)
	return { ...result, segments }
}

function checkCommandInternal(
	command: string,
	depth: number,
): { blocked: boolean; reason?: string } {
	if (depth > 4) {
		return {
			blocked: true,
			reason:
				'Command nesting too deep for safety analysis. Refusing to run for safety.',
		}
	}
	const { segments, unbalanced } = splitShellSegments(command)
	if (unbalanced) {
		return {
			blocked: true,
			reason:
				'Unbalanced shell input detected. Refusing to run safety checks on ambiguous command.',
		}
	}
	return checkParsedSegments(segments, depth)
}

function collectGitInvocations(segments: string[], depth = 0): GitInvocation[] {
	if (depth > 4) return []

	const invocations: GitInvocation[] = []
	for (const segment of segments) {
		const direct = parseGitInvocation(segment)
		if (direct) invocations.push(direct)

		const wrapped = extractWrappedShellCommand(segment)
		if (wrapped) {
			const wrappedSplit = splitShellSegments(wrapped)
			if (!wrappedSplit.unbalanced) {
				invocations.push(
					...collectGitInvocations(wrappedSplit.segments, depth + 1),
				)
			}
		}

		for (const nested of extractCommandSubstitutions(segment)) {
			const nestedSplit = splitShellSegments(nested)
			if (nestedSplit.unbalanced) continue
			invocations.push(
				...collectGitInvocations(nestedSplit.segments, depth + 1),
			)
		}
	}

	return invocations
}

type SafetyFinding = { blocked: true; reason: string } | null

function checkPushSafety(args: string[]): SafetyFinding {
	const hasForce = hasForceFlag(args)
	const refspecArgs = getPushRefspecArgs(args)
	const hasForceByRefspec = refspecArgs.some((arg) => arg.startsWith('+'))
	const hasMirror = hasLongFlag(args, '--mirror')
	const hasPrune = hasLongFlag(args, '--prune')
	const hasForceWithLease =
		hasLongFlag(args, '--force-with-lease') ||
		args.some((a) => a.startsWith('--force-with-lease='))
	const hasForceIfIncludes = hasLongFlag(args, '--force-if-includes')
	const hasProtectedLeaseTarget = args
		.filter((arg) => arg.startsWith('--force-with-lease='))
		.map((arg) => arg.slice('--force-with-lease='.length))
		.map((value) => value.split(':')[0] ?? '')
		.some((target) => isProtectedBranchLike(target))

	if (hasMirror) {
		return {
			blocked: true,
			reason:
				'git push --mirror can overwrite and delete remote refs destructively. Use explicit feature-branch pushes instead.',
		}
	}
	if (hasPrune) {
		return {
			blocked: true,
			reason:
				'git push --prune can delete remote refs unexpectedly. Use explicit, reviewed branch deletion workflows instead.',
		}
	}
	if (hasForce || hasForceByRefspec) {
		return {
			blocked: true,
			reason:
				'Force push can destroy remote history. Use --force-with-lease on a feature branch if you must.',
		}
	}
	if (hasForceWithLease || hasForceIfIncludes) {
		const targetsProtected = refspecArgs.some((arg) => {
			const target = arg.includes(':') ? (arg.split(':').at(-1) ?? '') : arg
			return isProtectedBranchRef(target)
		})
		if (targetsProtected || hasProtectedLeaseTarget) {
			return {
				blocked: true,
				reason:
					'Force push (even with --force-with-lease) to a protected branch can destroy shared history. Push to a feature branch and open a PR instead.',
			}
		}
	}

	if (
		hasLongFlag(args, '--delete') ||
		hasShortFlag(args, 'd') ||
		hasLongFlagPrefix(args, '--delete=')
	) {
		const deleteTargets = getPushDeleteTargets(args, refspecArgs).map((arg) =>
			normalizeBranchRef(arg),
		)
		if (deleteTargets.some((target) => isProtectedBranchRef(target))) {
			return {
				blocked: true,
				reason:
					'Deleting protected remote branches is blocked. Push to feature branches and use PR workflows.',
			}
		}
	}

	const deletionTargets = refspecArgs
		.filter((arg) => arg.startsWith(':'))
		.map((arg) => normalizeBranchRef(arg.slice(1)))
	if (deletionTargets.some((target) => isProtectedBranchRef(target))) {
		return {
			blocked: true,
			reason:
				'Deleting protected remote branches is blocked. Push to feature branches and use PR workflows.',
		}
	}

	return null
}

function checkResetSafety(args: string[]): SafetyFinding {
	if (args.includes('--hard')) {
		return {
			blocked: true,
			reason: 'Hard reset destroys uncommitted changes permanently.',
		}
	}
	if (args.includes('--merge')) {
		return {
			blocked: true,
			reason:
				'git reset --merge can lose uncommitted changes. Use `git merge --abort` to cleanly abort a merge.',
		}
	}
	return null
}

function checkCleanSafety(args: string[]): SafetyFinding {
	if (!hasForceFlag(args)) return null
	return {
		blocked: true,
		reason: 'git clean -f permanently deletes untracked files.',
	}
}

function checkCheckoutSafety(args: string[]): SafetyFinding {
	if (args.includes('.')) {
		return {
			blocked: true,
			reason: 'git checkout . discards all unstaged changes permanently.',
		}
	}
	const sepIdx = args.indexOf('--')
	if (sepIdx >= 0 && sepIdx < args.length - 1) {
		return {
			blocked: true,
			reason:
				'git checkout <ref> -- <path> overwrites files without backup. Use `git stash` to save changes first, or `git diff <ref> -- <path>` to review.',
		}
	}

	if (sepIdx < 0) {
		const hasBranchCreate =
			hasShortFlag(args, 'b') ||
			hasShortFlag(args, 'B') ||
			hasLongFlag(args, '--branch') ||
			hasLongFlag(args, '-b') ||
			hasLongFlag(args, '-B')
		if (!hasBranchCreate) {
			const nonFlagArgs = args.filter((a) => !a.startsWith('-'))
			if (nonFlagArgs.length >= 2) {
				return {
					blocked: true,
					reason:
						'git checkout <ref> <path> overwrites files without backup. Use `git stash` to save changes first, or `git diff <ref> -- <path>` to review.',
				}
			}
		}
	}
	return null
}

function checkRestoreSafety(args: string[]): SafetyFinding {
	const hasStaged = hasLongFlag(args, '--staged') || hasShortFlag(args, 'S')
	const hasSource = args.some((a) => a.startsWith('--source'))
	const nonFlagArgs = args.filter(
		(a) => !a.startsWith('-') && !a.startsWith('--'),
	)

	if (args.includes('.')) {
		return {
			blocked: true,
			reason: 'git restore . discards all unstaged changes permanently.',
		}
	}

	if (hasSource && nonFlagArgs.length > 0) {
		return {
			blocked: true,
			reason:
				'git restore --source overwrites working tree files from another ref. Use `git diff` to review changes first.',
		}
	}

	if (!hasStaged && !hasSource && nonFlagArgs.length > 0) {
		return {
			blocked: true,
			reason:
				'git restore <path> discards unstaged changes permanently. Use `git restore --staged <path>` to unstage, or `git stash` to save changes first.',
		}
	}
	return null
}

function checkBranchSafety(args: string[]): SafetyFinding {
	if (hasShortFlag(args, 'D')) {
		return {
			blocked: true,
			reason: 'git branch -D force-deletes a branch even if not merged.',
		}
	}
	if (
		(hasLongFlag(args, '--delete') || hasShortFlag(args, 'd')) &&
		hasForceFlag(args)
	) {
		return {
			blocked: true,
			reason:
				'git branch --delete --force force-deletes a branch even if not merged.',
		}
	}
	return null
}

function checkWorktreeSafety(args: string[]): SafetyFinding {
	if ((args[0] === 'remove' || args[1] === 'remove') && hasForceFlag(args)) {
		return {
			blocked: true,
			reason:
				'Force-removing a worktree can destroy uncommitted work. Use `bunx @side-quest/git worktree delete` which checks status first.',
		}
	}
	return null
}

function checkStashSafety(args: string[]): SafetyFinding {
	if (args[0] === 'drop') {
		return {
			blocked: true,
			reason:
				'git stash drop permanently deletes a stash entry. Use `git stash list` to review stashes first.',
		}
	}
	if (args[0] === 'clear') {
		return {
			blocked: true,
			reason:
				'git stash clear destroys all stash entries permanently. Use `git stash list` to review first.',
		}
	}
	return null
}

function checkFilterBranchSafety(): SafetyFinding {
	return {
		blocked: true,
		reason:
			'git filter-branch rewrites history destructively. Use safer migration tooling and backups first.',
	}
}

function checkReflogSafety(args: string[]): SafetyFinding {
	if (args[0] !== 'expire') return null
	return {
		blocked: true,
		reason:
			'git reflog expire can permanently remove recovery history. Avoid destructive reflog pruning in agent workflows.',
	}
}

function checkUpdateRefSafety(args: string[]): SafetyFinding {
	if (args[0] !== '-d' && !args.includes('--delete')) return null
	return {
		blocked: true,
		reason:
			'git update-ref -d/--delete can remove refs destructively. Use safer branch/tag workflows.',
	}
}

function checkGcSafety(args: string[]): SafetyFinding {
	if (!args.includes('--prune=now') && !args.includes('--prune=all')) {
		return null
	}
	return {
		blocked: true,
		reason:
			'git gc --prune=now/all permanently removes unreachable objects immediately. Use `git gc` without --prune=now to allow the default grace period.',
	}
}

function extractRebaseExecCommand(
	arg: string,
	args: string[],
	idx: number,
): string | undefined {
	if (arg === '--exec' || arg === '-x') return args[idx + 1]
	if (arg.startsWith('-x')) return arg.slice(2)
	if (!arg.startsWith('--exec=')) return undefined
	let val = arg.slice('--exec='.length)
	if (
		val.length >= 2 &&
		((val.startsWith('"') && val.endsWith('"')) ||
			(val.startsWith("'") && val.endsWith("'")))
	) {
		val = val.slice(1, -1)
	}
	return val
}

function checkRebaseSafety(args: string[], depth: number): SafetyFinding {
	for (let idx = 0; idx < args.length; idx++) {
		const arg = args[idx] || ''
		const execCmd = extractRebaseExecCommand(arg, args, idx)
		if (!execCmd) continue
		const execResult = checkCommandInternal(execCmd, depth + 1)
		if (execResult.blocked) {
			return {
				blocked: true,
				reason: `git rebase --exec runs a destructive command: ${execResult.reason}`,
			}
		}
	}
	return null
}

const GIT_SUBCOMMAND_CHECKS: ReadonlyMap<
	string,
	(args: string[], depth: number) => SafetyFinding
> = new Map([
	['push', checkPushSafety],
	['reset', checkResetSafety],
	['clean', checkCleanSafety],
	['checkout', checkCheckoutSafety],
	['restore', checkRestoreSafety],
	['branch', checkBranchSafety],
	['worktree', checkWorktreeSafety],
	['stash', checkStashSafety],
	['filter-branch', checkFilterBranchSafety],
	['reflog', checkReflogSafety],
	['update-ref', checkUpdateRefSafety],
	['gc', checkGcSafety],
	['rebase', checkRebaseSafety],
])

function checkInlineInterpreterExec(
	normalizedHead: string | null,
	args: string[],
	segment: string,
): SafetyFinding {
	const inlineScript = getInlineExecScript(normalizedHead, args)
	if (inlineScript !== null) {
		return {
			blocked: true,
			reason:
				'Inline interpreter execution (-c/-e/-r/--eval) cannot be safety-analyzed reliably. Use direct commands instead.',
		}
	}
	if (
		hasHereScriptRedirection(segment) &&
		['python', 'python3', 'node', 'ruby', 'perl', 'php', 'lua'].includes(
			normalizedHead ?? '',
		)
	) {
		return {
			blocked: true,
			reason:
				'Interpreter commands receiving heredoc/here-string input cannot be safety-analyzed reliably.',
		}
	}
	return null
}

function checkXargsReplaceTemplate(
	normalizedHead: string | null,
	args: string[],
	segment: string,
): SafetyFinding {
	if (normalizedHead !== 'xargs') return null
	const hasReplaceTemplate = args.some(
		(arg) =>
			arg === '-I' ||
			arg.startsWith('-I') ||
			arg === '--replace' ||
			arg.startsWith('--replace='),
	)
	if (!hasReplaceTemplate) return null

	const tail = extractWrappedShellCommand(segment)
	const tailHead = tail
		? normalizeExecutableName(getCommandWords(tail).head)
		: null
	if (tailHead && ['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(tailHead)) {
		return {
			blocked: true,
			reason:
				'xargs replacement templates piped into shell commands cannot be safety-analyzed. Avoid xargs -I with sh/bash.',
		}
	}
	return null
}

const STDIN_SHELL_HEADS = [
	'sh',
	'bash',
	'zsh',
	'dash',
	'ksh',
	'fish',
	'pwsh',
	'powershell',
]

function checkShellReadsStdin(
	normalizedHead: string | null,
	args: string[],
	segment: string,
): SafetyFinding {
	if (!STDIN_SHELL_HEADS.includes(normalizedHead ?? '')) return null
	const readsCommandsFromStdin =
		args.length === 0 ||
		args.includes('-s') ||
		args.includes('--stdin') ||
		hasHereScriptRedirection(segment)
	if (!readsCommandsFromStdin) return null
	return {
		blocked: true,
		reason:
			'Shell commands reading script input from stdin cannot be safety-analyzed. Avoid piping commands into sh/bash.',
	}
}

function checkFindDelete(
	normalizedHead: string | null,
	args: string[],
): SafetyFinding {
	if (normalizedHead !== 'find') return null
	if (args.includes('-delete')) {
		return {
			blocked: true,
			reason:
				'find -delete permanently removes files. Use `find ... -print` first to review, then delete manually.',
		}
	}
	for (let i = 0; i < args.length - 1; i++) {
		if ((args[i] || '') !== '-exec') continue
		const next = normalizeExecutableName(args[i + 1] || '')
		if (next === 'rm') {
			return {
				blocked: true,
				reason:
					'find -exec rm permanently removes files. Use `find ... -print` first to review, then delete manually.',
			}
		}
	}
	return null
}

function checkRmWorktreeDeletion(
	normalizedHead: string | null,
	args: string[],
): SafetyFinding {
	if (normalizedHead !== 'rm') return null
	const targetsWorktrees = args.some((arg) =>
		/\.worktrees(?:[/\\]|$)/.test(arg),
	)
	if (!targetsWorktrees || !hasRecursiveForceRmArgs(args)) return null
	return {
		blocked: true,
		reason:
			'Deleting .worktrees/ directly bypasses git worktree cleanup. Use `bunx @side-quest/git worktree clean` instead.',
	}
}

function checkNonGitSegmentSafety(
	segment: string,
	words: string[],
	cmdIndex: number,
	normalizedHead: string | null,
): SafetyFinding {
	if (cmdIndex < 0) return null
	const args = words.slice(cmdIndex + 1)
	return (
		checkInlineInterpreterExec(normalizedHead, args, segment) ??
		checkXargsReplaceTemplate(normalizedHead, args, segment) ??
		checkShellReadsStdin(normalizedHead, args, segment) ??
		checkFindDelete(normalizedHead, args) ??
		checkRmWorktreeDeletion(normalizedHead, args)
	)
}

type CommandCheckResult = { blocked: boolean; reason?: string }

function checkWrappedCommandSafety(
	segment: string,
	depth: number,
): CommandCheckResult | null {
	const wrapped = extractWrappedShellCommand(segment)
	if (!wrapped) return null
	const result = checkCommandInternal(wrapped, depth + 1)
	return result.blocked ? result : null
}

function checkEmbeddedSubstitutionsSafety(
	segment: string,
	depth: number,
): CommandCheckResult | null {
	for (const nested of extractCommandSubstitutions(segment)) {
		const result = checkCommandInternal(nested, depth + 1)
		if (result.blocked) return result
	}
	return null
}

function checkGitInvocationSafety(
	segment: string,
	depth: number,
): CommandCheckResult | null {
	const gitInvocation = parseGitInvocation(segment)
	if (!gitInvocation) return null
	const checker = GIT_SUBCOMMAND_CHECKS.get(gitInvocation.subcommand)
	return checker?.(gitInvocation.args, depth) ?? null
}

function checkParsedSegments(
	segments: string[],
	depth: number,
): { blocked: boolean; reason?: string } {
	for (const segment of segments) {
		const { words, cmdIndex, head } = getCommandWords(segment)
		const normalizedHead = normalizeExecutableName(head)

		const result =
			checkWrappedCommandSafety(segment, depth) ??
			checkEmbeddedSubstitutionsSafety(segment, depth) ??
			checkGitInvocationSafety(segment, depth) ??
			checkNonGitSegmentSafety(segment, words, cmdIndex, normalizedHead)

		if (result) return result
	}
	return { blocked: false }
}

export type NarrowRuleId =
	| 'force-push'
	| 'hard-reset'
	| 'forced-clean'
	| 'whole-tree-discard'
	| 'forced-switch'
	| 'stage-everything'

interface NarrowRule {
	readonly id: NarrowRuleId
	readonly matches: (invocation: GitInvocation) => boolean
	readonly reason: string
	readonly saferWay: string
}

const WHOLE_TREE_PATHSPECS: ReadonlySet<string> = new Set([
	'.',
	'./',
	':/',
	':(top)',
])

function hasWholeTreePathspec(args: readonly string[]): boolean {
	return args.some((arg) => WHOLE_TREE_PATHSPECS.has(arg))
}

function restoresOnlyTheIndex(args: string[]): boolean {
	const separator = args.indexOf('--')
	const options = separator === -1 ? args : args.slice(0, separator)
	const staged = hasLongFlag(options, '--staged') || hasShortFlag(options, 'S')
	const worktree =
		hasLongFlag(options, '--worktree') || hasShortFlag(options, 'W')
	return staged && !worktree
}

const NARROW_RULES: readonly NarrowRule[] = [
	{
		id: 'force-push',
		matches: ({ subcommand, args }) =>
			subcommand === 'push' &&
			(hasForceFlag(args) ||
				args.some(
					(arg) =>
						arg.startsWith('--force-with-lease') ||
						arg === '--force-if-includes' ||
						arg === '--mirror' ||
						arg.startsWith('+'),
				)),
		reason: 'Rewrites remote history that other clones may already have.',
		saferWay:
			'Integrate the remote first, then push without force: git pull --rebase && git push',
	},
	{
		id: 'hard-reset',
		matches: ({ subcommand, args }) =>
			subcommand === 'reset' && args.includes('--hard'),
		reason: 'Discards every uncommitted change with no way to recover it.',
		saferWay:
			'Keep local edits: git reset --keep <ref>, or save them first with git stash push',
	},
	{
		id: 'forced-clean',
		matches: ({ subcommand, args }) =>
			subcommand === 'clean' && hasForceFlag(args),
		reason: 'Permanently deletes untracked files that git cannot restore.',
		saferWay: 'Preview with git clean -n, then remove named paths: rm <path>',
	},
	{
		id: 'whole-tree-discard',
		matches: ({ subcommand, args }) =>
			((subcommand === 'restore' && !restoresOnlyTheIndex(args)) ||
				subcommand === 'checkout') &&
			hasWholeTreePathspec(args),
		reason: 'Overwrites every path at once, including changes you meant to keep.',
		saferWay:
			'Restore named paths: git restore <path>, or save everything first with git stash push',
	},
	{
		id: 'forced-switch',
		matches: ({ subcommand, args }) =>
			(subcommand === 'checkout' || subcommand === 'switch') &&
			(hasForceFlag(args) || hasLongFlag(args, '--discard-changes')),
		reason: 'Switches branches by throwing away uncommitted changes.',
		saferWay:
			'Save the changes first with git stash push, then switch without force',
	},
	{
		id: 'stage-everything',
		matches: ({ subcommand, args }) =>
			subcommand === 'add' &&
			(hasWholeTreePathspec(args) ||
				hasLongFlag(args, '--all') ||
				hasShortFlag(args, 'A')),
		reason: 'Stages every file, including ones you did not mean to commit.',
		saferWay: 'Stage named paths: git add <path> <path>',
	},
]

export type NarrowVerdict =
	| {
			readonly decision: 'refuse'
			readonly ruleId: NarrowRuleId
			readonly reason: string
			readonly saferWay: string
	  }
	| { readonly decision: 'allow'; readonly warnings: readonly string[] }

type NarrowRefusal = Extract<NarrowVerdict, { decision: 'refuse' }>

function refusal(rule: NarrowRule): NarrowRefusal {
	return {
		decision: 'refuse',
		ruleId: rule.id,
		reason: rule.reason,
		saferWay: rule.saferWay,
	}
}

function rebaseExecSegments(invocation: GitInvocation): string[][] {
	if (invocation.subcommand !== 'rebase') return []
	const bodies = invocation.args
		.map((arg, idx) => extractRebaseExecCommand(arg, invocation.args, idx))
		.filter((body): body is string => Boolean(body))
	return bodies
		.map((body) => splitShellSegments(body))
		.filter((nested) => !nested.unbalanced)
		.map((nested) => nested.segments)
}

function findNarrowRefusal(
	segments: string[],
	depth: number,
): NarrowRefusal | undefined {
	for (const invocation of collectGitInvocations(segments)) {
		const rule = NARROW_RULES.find((candidate) => candidate.matches(invocation))
		if (rule) return refusal(rule)
		if (depth >= 4) continue
		for (const nested of rebaseExecSegments(invocation)) {
			const found = findNarrowRefusal(nested, depth + 1)
			if (found) return found
		}
	}
	return undefined
}

export function checkNarrowCommand(command: string): NarrowVerdict {
	const { segments, unbalanced } = splitShellSegments(command)
	if (unbalanced) {
		return {
			decision: 'allow',
			warnings: [
				'Unbalanced shell input detected. Narrow mode could not check it.',
			],
		}
	}
	const found = findNarrowRefusal(segments, 0)
	if (found) return found
	const strict = checkParsedSegments(segments, 0)
	return {
		decision: 'allow',
		warnings: strict.blocked && strict.reason ? [strict.reason] : [],
	}
}

export function checkFileEdit(filePath: string): {
	blocked: boolean
	reason?: string
} {
	for (const { pattern, reason } of PROTECTED_FILE_PATTERNS) {
		if (pattern.test(filePath)) {
			return { blocked: true, reason }
		}
	}
	return { blocked: false }
}

function resolveFilePath(filePath: string): string {
	let existingAncestor = resolve(filePath)
	const missingSuffix: string[] = []
	while (existingAncestor !== dirname(existingAncestor) && !existsSync(existingAncestor)) {
		missingSuffix.unshift(basename(existingAncestor))
		existingAncestor = dirname(existingAncestor)
	}
	if (!existsSync(existingAncestor)) return resolve(filePath)

	try {
		return resolve(realpathSync(existingAncestor), ...missingSuffix)
	} catch {
		return resolve(filePath)
	}
}

export async function checkWorktreeIsolation(filePath: string): Promise<{
	blocked: boolean
	reason?: string

	branch?: string | undefined
}> {
	const resolvedFilePath = resolveFilePath(filePath)

	let dir = dirname(resolvedFilePath)
	while (dir !== dirname(dir) && !existsSync(dir)) {
		dir = dirname(dir)
	}
	if (!existsSync(dir)) return { blocked: false }

	const gitDir = await runGit(['rev-parse', '--absolute-git-dir'], { cwd: dir })
	if (gitDir.exitCode !== 0) return { blocked: false }

	const commonDir = await runGit(
		['rev-parse', '--path-format=absolute', '--git-common-dir'],
		{ cwd: dir },
	)
	if (commonDir.exitCode !== 0) return { blocked: false }

	if (gitDir.stdout !== commonDir.stdout) return { blocked: false }

	const branch = (await getCurrentBranch(dir)) ?? undefined
	const repo = commonDir.stdout.replace(/\/\.git$/, '')

	return {
		blocked: true,
		branch,
		reason:
			`Worktree isolation: this edit targets the MAIN CHECKOUT of ${repo}` +
			`${branch ? ` (branch ${branch})` : ''}.\n` +
			`Isolate first: EnterWorktree, or the \`worktree\` skill (new/attach).\n` +
			`The trigger is the edit, not the task — edit size, file type ` +
			`(config/dotfile/gitignore/docs), and "this repo is incidental to the ` +
			`session" do not exempt it. Read-only work stays in the main checkout.`,
	}
}

export function isCommitCommand(
	command: string,
	preParsedSegments?: string[],
): {
	isCommit: boolean
	hasNoVerify: boolean
	hasWipMessage: boolean
} {
	const segments = preParsedSegments ?? splitShellSegments(command).segments
	const commitInvocations = collectGitInvocations(segments).filter(
		(invocation) => invocation.subcommand === 'commit',
	)

	if (commitInvocations.length === 0) {
		return { isCommit: false, hasNoVerify: false, hasWipMessage: false }
	}

	const commitStates = commitInvocations.map((invocation) => {
		const args = invocation.args ?? []
		const hasNoVerify =
			hasLongFlag(args, '--no-verify') || hasShortFlag(args, 'n')
		const commitMessages = extractCommitMessages(args)
		const hasWipMessage = commitMessages.some((msg) =>
			WIP_MESSAGE_PATTERNS.some((p) => p.test(msg)),
		)
		return { hasNoVerify, hasWipMessage }
	})

	const hasNoVerify = commitStates.some((state) => state.hasNoVerify)
	const hasWipMessage = hasNoVerify
		? commitStates
				.filter((state) => state.hasNoVerify)
				.every((state) => state.hasWipMessage)
		: false

	return { isCommit: true, hasNoVerify, hasWipMessage }
}

interface CommitSubcommandRule {
	readonly controlFlow: readonly string[]
	readonly suppressesCommit: readonly string[]
	readonly shortSuppress?: string
}

const SEQUENCER_COMMIT_RULE: CommitSubcommandRule = {
	controlFlow: ['--abort', '--continue', '--quit', '--skip'],
	suppressesCommit: ['--no-commit'],
	shortSuppress: 'n',
}

const COMMIT_SUBCOMMAND_RULES: ReadonlyMap<string, CommitSubcommandRule> =
	new Map([
		['commit', { controlFlow: [], suppressesCommit: [] }],
		['cherry-pick', SEQUENCER_COMMIT_RULE],
		['revert', SEQUENCER_COMMIT_RULE],
		[
			'merge',
			{
				controlFlow: ['--abort', '--continue', '--quit'],
				suppressesCommit: ['--squash', '--ff-only', '--no-commit'],
			},
		],
	])

function invocationCreatesCommit({ subcommand, args }: GitInvocation): boolean {
	const rule = COMMIT_SUBCOMMAND_RULES.get(subcommand)
	if (!rule) return false
	const isControlFlow = rule.controlFlow.some((flag) => hasLongFlag(args, flag))
	const suppressesCommit =
		rule.suppressesCommit.some((flag) => hasLongFlag(args, flag)) ||
		(rule.shortSuppress !== undefined && hasShortFlag(args, rule.shortSuppress))
	return !isControlFlow && !suppressesCommit
}

export function hasProtectedBranchCommitAction(
	command: string,
	preParsedSegments?: string[],
): boolean {
	const segments = preParsedSegments ?? splitShellSegments(command).segments
	const invocations = collectGitInvocations(segments)
	return invocations.some(invocationCreatesCommit)
}

export function hasImplicitProtectedBranchForceLeasePush(
	command: string,
	preParsedSegments?: string[],
): boolean {
	const segments = preParsedSegments ?? splitShellSegments(command).segments
	const invocations = collectGitInvocations(segments)

	for (const invocation of invocations) {
		if (invocation.subcommand !== 'push') continue

		const args = invocation.args
		const hasForceWithLease =
			hasLongFlag(args, '--force-with-lease') ||
			args.some((a) => a.startsWith('--force-with-lease='))
		const hasForceIfIncludes = hasLongFlag(args, '--force-if-includes')
		if (!hasForceWithLease && !hasForceIfIncludes) continue

		const explicitRefspecs = getPushRefspecArgs(args)
		if (explicitRefspecs.length === 0) return true
	}

	return false
}

const GIT_CLONE_OPTIONS_WITH_VALUE = new Set([
	'-o',
	'--origin',
	'-b',
	'--branch',
	'-u',
	'--upload-pack',
	'--reference',
	'--reference-if-able',
	'--separate-git-dir',
	'--depth',
	'--shallow-since',
	'--shallow-exclude',
	'-j',
	'--jobs',
	'--template',
	'-c',
	'--config',
	'--server-option',
	'--filter',
	'--bundle-uri',
	'--ref-format',
])

const GH_REPO_CLONE_OPTIONS_WITH_VALUE = new Set([
	'-u',
	'--upstream-remote-name',
])

const GIT_WORKTREE_ADD_OPTIONS_WITH_VALUE = new Set(['-b', '-B', '--reason'])

function collectPositionalArgs(
	args: readonly string[],
	optionsWithValue: ReadonlySet<string>,
	stopAtDoubleDash: boolean,
): string[] {
	const positional: string[] = []
	let afterDoubleDash = false
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] || ''
		if (afterDoubleDash) {
			positional.push(arg)
			continue
		}
		if (arg === '--') {
			if (stopAtDoubleDash) break
			afterDoubleDash = true
			continue
		}
		if (optionsWithValue.has(arg)) {
			i++
			continue
		}
		if (arg.startsWith('-')) continue
		positional.push(arg)
	}
	return positional
}

function deriveRepoFolderName(repoSpec: string): string {
	const trimmed = repoSpec.replace(/\/+$/, '')
	const tail = trimmed.split(/[/:]/).pop() || ''
	const stripped = tail.endsWith('.git') ? tail.slice(0, -4) : tail
	return stripped || 'repo'
}

function isInsideDirectory(targetPath: string, rootDir: string): boolean {
	const rel = relative(rootDir, targetPath)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function hasAllowedWorktreeSegment(resolvedTarget: string): boolean {
	const segments = resolvedTarget.replaceAll('\\', '/').split('/')
	for (let i = 0; i < segments.length; i++) {
		if (segments[i] === '.worktrees' && i + 1 < segments.length) {
			return true
		}
		if (
			segments[i] === '.claude' &&
			segments[i + 1] === 'worktrees' &&
			i + 2 < segments.length
		) {
			return true
		}
	}
	return false
}

function collectAllowedTempRoots(
	env: Record<string, string | undefined>,
): string[] {
	const primaryTemp =
		typeof env.TMPDIR === 'string' && env.TMPDIR.length > 0
			? env.TMPDIR
			: tmpdir()
	const roots = new Set<string>()
	roots.add(resolve(primaryTemp))
	roots.add(resolveFilePath(primaryTemp))
	return [...roots]
}

const MKTEMP_SYNTHETIC_DIRNAME = '__mktemp__'

function expandKnownShellPathVars(
	rawPath: string,
	home: string,
	tempRoot: string,
	mktempVars: ReadonlySet<string>,
): string {
	if (rawPath === '~') return home
	if (rawPath.startsWith('~/')) return resolve(home, rawPath.slice(2))
	const syntheticTempDir = resolve(tempRoot, MKTEMP_SYNTHETIC_DIRNAME)
	for (const name of mktempVars) {
		if (rawPath === `$${name}` || rawPath === `\${${name}}`) {
			return syntheticTempDir
		}
		if (rawPath.startsWith(`$${name}/`)) {
			return `${syntheticTempDir}${rawPath.slice(name.length + 1)}`
		}
		if (rawPath.startsWith(`\${${name}}/`)) {
			return `${syntheticTempDir}${rawPath.slice(name.length + 3)}`
		}
	}
	return rawPath
		.replace(/^\$HOME(?=\/|$)/, home)
		.replace(/^\$\{HOME\}(?=\/|$)/, home)
		.replace(/^\$TMPDIR(?=\/|$)/, tempRoot)
		.replace(/^\$\{TMPDIR\}(?=\/|$)/, tempRoot)
}

function startsWithUnresolvedShellVar(pathValue: string): boolean {
	return /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*[^}]*\})(?:\/|$)/.test(
		pathValue,
	)
}

function resolvePathForCloneCheck(
	rawPath: string,
	baseCwd: string | null,
	home: string,
	tempRoot: string,
	mktempVars: ReadonlySet<string>,
): string | null {
	const expanded = expandKnownShellPathVars(rawPath, home, tempRoot, mktempVars)
	if (startsWithUnresolvedShellVar(expanded)) return null
	if (isAbsolute(expanded)) return resolveFilePath(expanded)
	if (baseCwd === null) return null
	return resolveFilePath(resolve(baseCwd, expanded))
}

function isPathInTempRoot(
	rawPath: string,
	baseCwd: string | null,
	mktempVars: ReadonlySet<string>,
	env: Record<string, string | undefined>,
): boolean {
	const home = env.HOME || homedir()
	const tempRoot = env.TMPDIR || tmpdir()
	const resolvedTarget = resolvePathForCloneCheck(
		rawPath,
		baseCwd,
		home,
		tempRoot,
		mktempVars,
	)
	if (resolvedTarget === null) return false
	const tempRoots = collectAllowedTempRoots(env)
	return tempRoots.some((root) => isInsideDirectory(resolvedTarget, root))
}

function extractCommandSubstitutionBody(rawValue: string): string | null {
	const trimmed = rawValue.trim()
	const unwrapped =
		trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
			? trimmed.slice(1, -1).trim()
			: trimmed
	if (unwrapped.startsWith('$(') && unwrapped.endsWith(')')) {
		return unwrapped.slice(2, -1).trim()
	}
	if (unwrapped.length >= 2 && unwrapped.startsWith('`') && unwrapped.endsWith('`')) {
		return unwrapped.slice(1, -1).trim()
	}
	return null
}

function isMktempDirCommand(innerCommand: string): boolean {
	const { words, cmdIndex, head } = getCommandWords(innerCommand)
	if (cmdIndex < 0 || !head) return false
	let idx = cmdIndex
	let exe = normalizeExecutableName(head)
	if (exe === 'command' && idx + 1 < words.length) {
		idx++
		exe = normalizeExecutableName(words[idx] || null)
	}
	if (exe !== 'mktemp') return false
	const args = words.slice(idx + 1)
	return hasShortFlag(args, 'd') || hasLongFlag(args, '--directory')
}

function extractCdTargetWord(segment: string): string | null {
	const words = splitShellWords(segment)
	if (words[0] !== 'cd' || words.length < 2) return null
	const target = words[words.length - 1] || ''
	if (!target || target.startsWith('-')) return null
	return target
}

function isPwdCommand(segment: string): boolean {
	const { head } = getCommandWords(segment)
	return normalizeExecutableName(head) === 'pwd'
}

function isTempDirCanonicalization(
	innerCommand: string,
	currentCwd: string | null,
	mktempVars: ReadonlySet<string>,
	env: Record<string, string | undefined>,
): boolean {
	const parsed = splitShellSegments(innerCommand)
	if (parsed.unbalanced || parsed.segments.length !== 2) return false
	const cdTarget = extractCdTargetWord(parsed.segments[0] || '')
	if (!cdTarget || !isPwdCommand(parsed.segments[1] || '')) return false
	return isPathInTempRoot(cdTarget, currentCwd, mktempVars, env)
}

const ASSIGNMENT_DECLARATION_HEADS = new Set([
	'export',
	'local',
	'readonly',
	'declare',
	'typeset',
])

function parseStandaloneAssignment(
	segment: string,
): { name: string; rawValue: string } | null {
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

function updateMktempVarsForSegment(
	segment: string,
	currentCwd: string | null,
	mktempVars: Set<string>,
	env: Record<string, string | undefined>,
): void {
	const words = splitShellWords(segment)
	if (words[0] === 'unset') {
		for (const arg of words.slice(1)) {
			if (!arg.startsWith('-')) mktempVars.delete(arg)
		}
		return
	}
	const assignment = parseStandaloneAssignment(segment)
	if (!assignment) return
	const substBody = extractCommandSubstitutionBody(assignment.rawValue)
	if (
		substBody !== null &&
		(isMktempDirCommand(substBody) ||
			(mktempVars.has(assignment.name) &&
				isTempDirCanonicalization(substBody, currentCwd, mktempVars, env)))
	) {
		mktempVars.add(assignment.name)
		return
	}
	mktempVars.delete(assignment.name)
}

function extractGitDashCTargets(segment: string): string[] {
	const words = splitShellWords(segment)
	const gitIdx = words.findIndex(
		(word) => normalizeExecutableName(word || null) === 'git',
	)
	if (gitIdx === -1) return []
	const targets: string[] = []
	let i = gitIdx + 1
	while (i < words.length) {
		const word = words[i] || ''
		if (!word.startsWith('-') || word === '--') break
		if (word === '-C' && i + 1 < words.length) {
			targets.push(words[i + 1] || '')
			i += 2
			continue
		}
		if (word.startsWith('-C') && word.length > 2) {
			targets.push(word.slice(2))
			i++
			continue
		}
		if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(word)) {
			i += 2
			continue
		}
		i++
	}
	return targets
}

function resolveGitDashCCwdForCloneCheck(
	segment: string,
	currentCwd: string | null,
	mktempVars: ReadonlySet<string>,
	env: Record<string, string | undefined>,
): string | null {
	const targets = extractGitDashCTargets(segment)
	if (targets.length === 0) return currentCwd
	const home = env.HOME || homedir()
	const tempRoot = env.TMPDIR || tmpdir()
	let cwd = currentCwd
	for (const target of targets) {
		cwd = resolvePathForCloneCheck(target, cwd, home, tempRoot, mktempVars)
	}
	return cwd
}

function isTargetInAllowedHome(
	rawTarget: string,
	effectiveCwd: string | null,
	mktempVars: ReadonlySet<string>,
	env: Record<string, string | undefined>,
): boolean {
	const home = env.HOME || homedir()
	const tempRoot = env.TMPDIR || tmpdir()
	const resolvedTarget = resolvePathForCloneCheck(
		rawTarget,
		effectiveCwd,
		home,
		tempRoot,
		mktempVars,
	)
	if (resolvedTarget === null) return false
	const tempRoots = collectAllowedTempRoots(env)
	if (tempRoots.some((root) => isInsideDirectory(resolvedTarget, root))) {
		return true
	}
	if (hasAllowedWorktreeSegment(resolvedTarget)) return true
	const codexWorktrees = resolveFilePath(resolve(home, '.codex', 'worktrees'))
	if (isInsideDirectory(resolvedTarget, codexWorktrees)) return true
	const antigravityWorktrees = resolveFilePath(
		resolve(home, '.gemini', 'antigravity-cli', 'worktrees'),
	)
	if (isInsideDirectory(resolvedTarget, antigravityWorktrees)) return true
	return false
}

function parseGhRepoCloneTarget(
	segment: string,
): { repo: string; rawTarget: string; name: string } | null {
	const { words, cmdIndex, head } = getCommandWords(segment)
	if (cmdIndex < 0 || normalizeExecutableName(head) !== 'gh') return null
	const afterGh = words.slice(cmdIndex + 1)
	if (afterGh[0] !== 'repo' || afterGh[1] !== 'clone') return null
	const positional = collectPositionalArgs(
		afterGh.slice(2),
		GH_REPO_CLONE_OPTIONS_WITH_VALUE,
		true,
	)
	const repo = positional[0]
	if (!repo) return null
	const name = deriveRepoFolderName(repo)
	const rawTarget = positional[1] ?? `./${name}`
	return { repo, rawTarget, name }
}

function checkSegmentCloneOrWorktreeTarget(
	segment: string,
	currentCwd: string | null,
	mktempVars: ReadonlySet<string>,
	env: Record<string, string | undefined>,
): string | null {
	const gitInvocation = parseGitInvocation(segment)
	if (gitInvocation) {
		const effectiveCwd = resolveGitDashCCwdForCloneCheck(
			segment,
			currentCwd,
			mktempVars,
			env,
		)
		if (gitInvocation.subcommand === 'clone') {
			const positional = collectPositionalArgs(
				gitInvocation.args,
				GIT_CLONE_OPTIONS_WITH_VALUE,
				false,
			)
			const repo = positional[0]
			if (!repo) return null
			const name = deriveRepoFolderName(repo)
			const rawTarget = positional[1] ?? `./${name}`
			if (isTargetInAllowedHome(rawTarget, effectiveCwd, mktempVars, env)) {
				return null
			}
			return `Clone target "${rawTarget}" is outside the system temp folder. Use a throwaway temp folder and delete it when the job ends: T=$(mktemp -d) && git clone ${repo} "$T/${name}"`
		}
		if (
			gitInvocation.subcommand === 'worktree' &&
			gitInvocation.args[0] === 'add'
		) {
			const positional = collectPositionalArgs(
				gitInvocation.args.slice(1),
				GIT_WORKTREE_ADD_OPTIONS_WITH_VALUE,
				false,
			)
			const rawTarget = positional[0]
			if (!rawTarget) return null
			if (isTargetInAllowedHome(rawTarget, effectiveCwd, mktempVars, env)) {
				return null
			}
			const name = basename(rawTarget.replace(/\/+$/, '')) || 'worktree'
			return `Worktree target "${rawTarget}" is outside the system temp folder and worktree homes (.worktrees/, .claude/worktrees/, ~/.codex/worktrees/, ~/.gemini/antigravity-cli/worktrees/). Use <repo>/.worktrees/${name} or a throwaway temp folder and delete it when the job ends: T=$(mktemp -d) && git worktree add "$T/${name}"`
		}
	}

	const ghClone = parseGhRepoCloneTarget(segment)
	if (ghClone) {
		if (isTargetInAllowedHome(ghClone.rawTarget, currentCwd, mktempVars, env)) {
			return null
		}
		return `Clone target "${ghClone.rawTarget}" is outside the system temp folder. Use a throwaway temp folder and delete it when the job ends: T=$(mktemp -d) && gh repo clone ${ghClone.repo} "$T/${ghClone.name}"`
	}

	return null
}

function collectCloneTargetWarningsFromSegments(
	segments: readonly string[],
	fallbackCwd: string | null,
	env: Record<string, string | undefined>,
	depth: number,
	inheritedMktempVars: ReadonlySet<string>,
): string[] {
	if (depth > 4) return []
	const warnings: string[] = []
	const mktempVars = new Set(inheritedMktempVars)
	let currentCwd: string | null = fallbackCwd
	const home = env.HOME || homedir()
	const tempRoot = env.TMPDIR || tmpdir()

	for (const segment of segments) {
		updateMktempVarsForSegment(segment, currentCwd, mktempVars, env)

		const words = splitShellWords(segment)
		if (words[0] === 'cd') {
			if (words.length === 1) {
				currentCwd = home
				continue
			}
			const cdTarget = extractCdTargetWord(segment)
			if (cdTarget) {
				currentCwd = resolvePathForCloneCheck(
					cdTarget,
					currentCwd,
					home,
					tempRoot,
					mktempVars,
				)
			}
			continue
		}

		const warning = checkSegmentCloneOrWorktreeTarget(
			segment,
			currentCwd,
			mktempVars,
			env,
		)
		if (warning) warnings.push(warning)

		const wrapped = extractWrappedShellCommand(segment)
		if (wrapped) {
			const wrappedSplit = splitShellSegments(wrapped)
			if (!wrappedSplit.unbalanced) {
				warnings.push(
					...collectCloneTargetWarningsFromSegments(
						wrappedSplit.segments,
						currentCwd,
						env,
						depth + 1,
						mktempVars,
					),
				)
			}
		}

		for (const nested of extractCommandSubstitutions(segment)) {
			const nestedSplit = splitShellSegments(nested)
			if (nestedSplit.unbalanced) continue
			warnings.push(
				...collectCloneTargetWarningsFromSegments(
					nestedSplit.segments,
					currentCwd,
					env,
					depth + 1,
					mktempVars,
				),
			)
		}
	}

	return warnings
}

export function checkCloneOrWorktreeTargetWarnings(
	command: string,
	fallbackCwd: string,
	env: Record<string, string | undefined> = process.env,
): string[] {
	const { segments, unbalanced } = splitShellSegments(command)
	if (unbalanced) return []
	return collectCloneTargetWarningsFromSegments(
		segments,
		fallbackCwd,
		env,
		0,
		new Set(),
	)
}

interface HookIo {
	readonly writeStdout: (text: string) => void
	readonly writeStderr: (text: string) => void
}

export interface HookRuntimeDeps {
	readonly readStdin?: () => Promise<string>
	readonly writeStdout?: (text: string) => void
	readonly writeStderr?: (text: string) => void
	readonly timeoutMs?: number
	readonly env?: Record<string, string | undefined>
	readonly getBranch?: (cwd: string) => Promise<string | null>
}

function formatDenyJson(reason: string, harness: HookHarness): string {
	if (harness === 'antigravity') {
		return JSON.stringify({ decision: 'deny', reason })
	}
	const hookSpecificOutput: PreToolUseDenyHookSpecificOutput = {
		hookEventName: 'PreToolUse',
		permissionDecision: 'deny',
		permissionDecisionReason: reason,
	}
	return JSON.stringify({ hookSpecificOutput })
}

function emitWarnings(
	warnings: readonly string[],
	harness: HookHarness,
	io: HookIo,
): void {
	if (warnings.length === 0) return
	const lines = warnings.map((warning) => `git-safety warning: ${warning}`)
	for (const line of lines) {
		io.writeStderr(`${line}\n`)
	}
	const combined = lines.join('\n')
	if (harness === 'antigravity') {
		io.writeStdout(`${JSON.stringify({ decision: 'allow', reason: combined })}\n`)
		return
	}
	const hookSpecificOutput: PreToolUseWarningHookSpecificOutput = {
		hookEventName: 'PreToolUse',
		additionalContext: combined,
	}
	io.writeStdout(
		`${JSON.stringify({ systemMessage: combined, hookSpecificOutput })}\n`,
	)
}

async function narrowCommitPolicyWarnings(
	command: string,
	fallbackCwd: string,
	getBranch: (cwd: string) => Promise<string | null>,
): Promise<string[]> {
	const { segments } = splitShellSegments(command)
	const warnings: string[] = []
	if (hasProtectedBranchCommitAction(command, segments)) {
		const branch = await getBranch(
			resolveEffectiveGitCwd(command, fallbackCwd),
		)
		if (branch && PROTECTED_BRANCHES.includes(branch)) {
			warnings.push(`Committing directly to protected branch ${branch}.`)
		}
	}
	const commit = isCommitCommand(command, segments)
	if (commit.hasNoVerify && !commit.hasWipMessage) {
		warnings.push('--no-verify skips pre-commit hooks on a non-WIP commit.')
	}
	return warnings
}

export async function runHookMain(deps: HookRuntimeDeps = {}): Promise<number> {
	const readStdin = deps.readStdin ?? (() => Bun.stdin.text())
	const io: HookIo = {
		writeStdout: deps.writeStdout ?? ((text) => process.stdout.write(text)),
		writeStderr: deps.writeStderr ?? ((text) => process.stderr.write(text)),
	}
	const timeoutMs = deps.timeoutMs ?? 4_000
	const env = deps.env ?? process.env
	const getBranch = deps.getBranch ?? getCurrentBranch

	let activeHarness: HookHarness = 'claude-or-codex'
	let settled = false

	const finishDeny = (reason: string, harness: HookHarness): number => {
		const exitCode = harness === 'antigravity' ? 0 : 2
		if (settled) return exitCode
		settled = true
		const nonEmptyReason =
			reason.trim().length > 0 ? reason : 'Blocked by git-safety.'
		io.writeStderr(`${nonEmptyReason}\n`)
		io.writeStdout(`${formatDenyJson(nonEmptyReason, harness)}\n`)
		return exitCode
	}

	const finishWarnings = (
		warnings: readonly string[],
		harness: HookHarness,
	): number => {
		if (settled) return 0
		settled = true
		emitWarnings(warnings, harness, io)
		return 0
	}

	let timer: ReturnType<typeof setTimeout> | undefined
	const timeoutPromise = new Promise<number>((resolveTimeout) => {
		timer = setTimeout(() => {
			resolveTimeout(
				finishDeny(
					'Safety hook timed out. Please retry the command.',
					activeHarness,
				),
			)
		}, timeoutMs)
		timer.unref()
	})

	const workPromise = (async (): Promise<number> => {
		try {
			let rawText: string
			try {
				rawText = await readStdin()
			} catch {
				return finishDeny(
					'Malformed hook input. Safety hook is failing closed.',
					activeHarness,
				)
			}

			activeHarness = detectHarnessFromRawText(rawText)

			let raw: unknown
			try {
				raw = JSON.parse(rawText)
			} catch {
				return finishDeny(
					'Malformed hook input. Safety hook is failing closed.',
					activeHarness,
				)
			}

			activeHarness = detectHarnessFromValue(raw)

			const input = parseHookInput(raw)
			if (!input) {
				return finishDeny(
					'Malformed hook input. Safety hook is failing closed.',
					activeHarness,
				)
			}
			activeHarness = input.harness

			const safetyMode = getGitSafetyMode(env)

			if (input.kind === 'file') {
				const filePath = input.filePath
				if (typeof filePath !== 'string') {
					return 0
				}

				const warnings: string[] = []
				const fileResult = checkFileEdit(filePath)
				if (fileResult.blocked) {
					const reason = fileResult.reason ?? 'Protected file.'
					if (safetyMode === 'strict') {
						return finishDeny(reason, input.harness)
					}
					warnings.push(reason)
				}

				const isolation = await checkWorktreeIsolation(filePath)
				if (isolation.blocked) {
					const reason = isolation.reason ?? 'Edit targets the main checkout.'
					if (safetyMode === 'strict') {
						return finishDeny(reason, input.harness)
					}
					warnings.push(reason)
				}

				return finishWarnings(warnings, input.harness)
			}

			if (input.kind !== 'shell' || typeof input.command !== 'string') {
				return 0
			}

			const command = input.command

			if (safetyMode === 'narrow') {
				const verdict = checkNarrowCommand(command)
				if (verdict.decision === 'refuse') {
					const message = `${verdict.reason}\nSafer: ${verdict.saferWay}`
					return finishDeny(message, input.harness)
				}
				const cwd = input.cwd ?? process.cwd()
				const warnings = [
					...verdict.warnings,
					...(await narrowCommitPolicyWarnings(command, cwd, getBranch)),
					...checkCloneOrWorktreeTargetWarnings(command, cwd, env),
				]
				return finishWarnings(warnings, input.harness)
			}

			const warnings: string[] = []
			const commandResult = checkCommand(command)
			if (commandResult.blocked) {
				const reason = commandResult.reason ?? 'Blocked command.'
				if (safetyMode === 'strict') {
					return finishDeny(reason, input.harness)
				}
				warnings.push(reason)
			}

			const commitCheck = isCommitCommand(command, commandResult.segments)
			const hasCommitAction = hasProtectedBranchCommitAction(
				command,
				commandResult.segments,
			)
			const hasImplicitForceLeasePush = hasImplicitProtectedBranchForceLeasePush(
				command,
				commandResult.segments,
			)

			if (
				safetyMode !== 'advisory' &&
				(hasCommitAction || hasImplicitForceLeasePush)
			) {
				const effectiveCwd = resolveEffectiveGitCwd(
					command,
					input.cwd ?? process.cwd(),
				)
				const branch = await getBranch(effectiveCwd)
				if (branch && PROTECTED_BRANCHES.includes(branch)) {
					if (hasCommitAction) {
						return finishDeny(
							[
								`BLOCKED: Cannot commit directly to ${branch}.`,
								'',
								'Create a feature branch first:',
								'  git checkout -b <type>/<description>',
								'',
								'Then commit on the new branch.',
							].join('\n'),
							input.harness,
						)
					}
					if (hasImplicitForceLeasePush) {
						return finishDeny(
							[
								`BLOCKED: Cannot lease-force-push implicitly to ${branch}.`,
								'',
								'Specify an explicit non-protected refspec or push from a feature branch.',
							].join('\n'),
							input.harness,
						)
					}
				}
			}

			if (safetyMode !== 'advisory' && commitCheck.isCommit) {
				const isLegitimateWip =
					commitCheck.hasNoVerify && commitCheck.hasWipMessage
				if (commitCheck.hasNoVerify && !isLegitimateWip) {
					return finishDeny(
						[
							'BLOCKED: --no-verify is only allowed for WIP checkpoint commits.',
							'',
							'For regular commits, remove --no-verify so pre-commit hooks run.',
							'For WIP checkpoints, use a WIP message pattern:',
							'  git commit --no-verify -m "chore(wip): <description>"',
						].join('\n'),
						input.harness,
					)
				}
			}

			warnings.push(
				...checkCloneOrWorktreeTargetWarnings(
					command,
					input.cwd ?? process.cwd(),
					env,
				),
			)
			return finishWarnings(warnings, input.harness)
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			return finishDeny(
				`Safety hook internal error (${message}). Failing closed; please retry.`,
				activeHarness,
			)
		}
	})()

	try {
		return await Promise.race([workPromise, timeoutPromise])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

if (import.meta.main) {
	process.exit(await runHookMain())
}
