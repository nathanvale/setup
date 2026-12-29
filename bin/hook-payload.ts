export type HookHarness = 'claude-or-codex' | 'antigravity'

export type HookEventName = 'PreToolUse' | 'PostToolUse'

export interface ParsedHookInput {
	readonly harness: HookHarness
	readonly eventName?: string | undefined
	readonly sessionId?: string | undefined
	readonly kind: 'shell' | 'file' | 'other'
	readonly command?: string | undefined
	readonly filePath?: string | undefined
	readonly cwd?: string | undefined
	readonly toolResponseStdout?: string | undefined
}

export interface HookIo {
	readonly writeStdout: (text: string) => void
	readonly writeStderr: (text: string) => void
}

interface PreToolUseDenyHookSpecificOutput {
	readonly hookEventName: 'PreToolUse'
	readonly permissionDecision: 'deny'
	readonly permissionDecisionReason?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractToolResponseStdout(value: unknown): string | undefined {
	if (typeof value === 'string') return value
	if (!isPlainRecord(value)) return undefined
	const stdout = value.stdout
	return typeof stdout === 'string' ? stdout : undefined
}

function parseAntigravityInput(
	value: Record<string, unknown>,
): ParsedHookInput | null {
	const toolCall = value.toolCall
	if (!isPlainRecord(toolCall)) return null
	if (typeof toolCall.name !== 'string') return null
	const cwd = value.cwd
	if (cwd !== undefined && typeof cwd !== 'string') return null
	const eventName =
		typeof value.hookEventName === 'string' ? value.hookEventName : undefined
	const sessionId =
		typeof value.conversationId === 'string' ? value.conversationId : undefined
	if (toolCall.name !== 'run_command') {
		return { harness: 'antigravity', eventName, sessionId, kind: 'other', cwd }
	}
	const args = toolCall.args
	if (!isPlainRecord(args) || typeof args.CommandLine !== 'string') {
		return { harness: 'antigravity', eventName, sessionId, kind: 'other', cwd }
	}
	return {
		harness: 'antigravity',
		eventName,
		sessionId,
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
	const eventName =
		typeof value.hook_event_name === 'string'
			? value.hook_event_name
			: undefined
	const sessionId =
		typeof value.session_id === 'string' ? value.session_id : undefined
	const toolResponseStdout = extractToolResponseStdout(value.tool_response)
	if (value.tool_name === 'Bash') {
		const command = toolInput?.command
		if (typeof command !== 'string') {
			return {
				harness: 'claude-or-codex',
				eventName,
				sessionId,
				kind: 'other',
				cwd,
				toolResponseStdout,
			}
		}
		return {
			harness: 'claude-or-codex',
			eventName,
			sessionId,
			kind: 'shell',
			command,
			cwd,
			toolResponseStdout,
		}
	}
	if (value.tool_name === 'Write' || value.tool_name === 'Edit') {
		const filePath = toolInput?.file_path
		if (typeof filePath !== 'string') {
			return {
				harness: 'claude-or-codex',
				eventName,
				sessionId,
				kind: 'other',
				cwd,
			}
		}
		return {
			harness: 'claude-or-codex',
			eventName,
			sessionId,
			kind: 'file',
			filePath,
			cwd,
		}
	}
	return {
		harness: 'claude-or-codex',
		eventName,
		sessionId,
		kind: 'other',
		cwd,
		toolResponseStdout,
	}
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

export function detectHarnessFromValue(value: unknown): HookHarness {
	if (!isPlainRecord(value)) return 'claude-or-codex'
	if (ANTIGRAVITY_PAYLOAD_KEYS.some((key) => Object.hasOwn(value, key))) {
		return 'antigravity'
	}
	return 'claude-or-codex'
}

export function detectHarnessFromRawText(rawText: string): HookHarness {
	if (
		/"(?:toolCall|hookEventName|conversationId|workspacePaths)"\s*:/.test(
			rawText,
		)
	) {
		return 'antigravity'
	}
	return 'claude-or-codex'
}

export function formatDenyJson(reason: string, harness: HookHarness): string {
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

export function formatPostToolUseContextJson(additionalContext: string): string {
	return JSON.stringify({
		hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext },
	})
}
