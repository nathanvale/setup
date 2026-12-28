import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
	detectHarnessFromRawText,
	detectHarnessFromValue,
	formatDenyJson,
	formatPostToolUseContextJson,
	type HookHarness,
	type HookIo,
	parseHookInput,
} from '../hook-payload'
import { checkDeleteCommand, findMktempDirSpecs } from './delete-command'
import {
	TEMP_ROOT_REPAIR_LINE,
	UNRECORDED_FOLDER_MESSAGE,
} from './delete-target'
import { countKeptMktempFolders } from './session-ledger-count'
import { matchesMktempDirSpec } from './session-ledger-record'
import {
	appendSessionLedgerEntries,
	type LedgerEntry,
	readSessionLedger,
	resolveSessionsDir,
	toSessionSlug,
} from './session-ledger'
import {
	collectTempRoots,
	resolveLocalCanonicalPath,
	resolveRemoteCanonicalPath,
} from './temp-root'

export const DELETE_SAFETY_SCOPE_NOTE =
	'delete-safety inspects Bash command text only; deletes made by a program (shutil.rmtree, fs.rm, find called by a script file) are not seen.'

export interface DeleteSafetyRuntimeDeps {
	readonly readStdin?: () => Promise<string>
	readonly writeStdout?: (text: string) => void
	readonly writeStderr?: (text: string) => void
	readonly env?: Readonly<Record<string, string | undefined>>
}

function emitRefusal(
	cause: string,
	repair: string,
	harness: HookHarness,
	io: HookIo,
): number {
	const message = `${cause}\n${repair}`
	io.writeStderr(`${message}\n`)
	io.writeStdout(`${formatDenyJson(message, harness)}\n`)
	return harness === 'antigravity' ? 0 : 2
}

function isExistingDirectory(pathValue: string): boolean {
	try {
		return statSync(pathValue).isDirectory()
	} catch {
		return false
	}
}

function recordPostToolUse(params: {
	readonly command: string
	readonly cwd: string | null
	readonly sessionId: string | undefined
	readonly toolResponseStdout: string | undefined
	readonly env: Readonly<Record<string, string | undefined>>
}): 'all-recorded' | 'some-unrecorded' {
	const slug = toSessionSlug(params.sessionId)
	if (slug === null) return 'all-recorded'
	if (typeof params.toolResponseStdout !== 'string') return 'all-recorded'
	const specs = findMktempDirSpecs(params.command)
	if (specs.length === 0) return 'all-recorded'

	const tempRoots = collectTempRoots(params.env)
	const entries: LedgerEntry[] = []
	const seen = new Set<string>()
	for (const rawLine of params.toolResponseStdout.split('\n')) {
		const candidate = rawLine.trim()
		if (candidate.length === 0 || !isAbsolute(candidate)) continue
		for (const spec of specs) {
			let canonical: string
			if (spec.host === 'local') {
				if (!isExistingDirectory(candidate)) continue
				canonical = resolveLocalCanonicalPath(candidate)
			} else {
				canonical = resolveRemoteCanonicalPath(candidate)
			}
			if (
				!matchesMktempDirSpec({
					canonicalPath: canonical,
					spec,
					tempRoots,
					cwd: params.cwd,
					env: params.env,
				})
			) {
				continue
			}
			const key = `${spec.host}\0${canonical}`
			if (seen.has(key)) continue
			seen.add(key)
			entries.push({ host: spec.host, path: canonical })
		}
	}

	if (entries.length > 0) {
		appendSessionLedgerEntries(resolveSessionsDir(params.env), slug, entries)
	}
	return entries.length < countKeptMktempFolders(params.command)
		? 'some-unrecorded'
		: 'all-recorded'
}

export async function runDeleteSafetyHook(
	deps: DeleteSafetyRuntimeDeps = {},
): Promise<number> {
	const readStdin = deps.readStdin ?? (() => Bun.stdin.text())
	const io: HookIo = {
		writeStdout: deps.writeStdout ?? ((text) => process.stdout.write(text)),
		writeStderr: deps.writeStderr ?? ((text) => process.stderr.write(text)),
	}
	const env = deps.env ?? process.env
	let harness: HookHarness = 'claude-or-codex'

	try {
		const rawText = await readStdin()
		harness = detectHarnessFromRawText(rawText)

		let raw: unknown
		try {
			raw = JSON.parse(rawText)
		} catch {
			return emitRefusal(
				'Refused malformed hook payload: delete-safety fails closed.',
				TEMP_ROOT_REPAIR_LINE,
				harness,
				io,
			)
		}

		harness = detectHarnessFromValue(raw)
		const input = parseHookInput(raw)
		if (input === null) {
			return emitRefusal(
				'Refused malformed hook payload: delete-safety fails closed.',
				TEMP_ROOT_REPAIR_LINE,
				harness,
				io,
			)
		}
		harness = input.harness

		if (input.kind !== 'shell' || typeof input.command !== 'string') {
			return 0
		}

		if (input.eventName === 'PostToolUse') {
			const outcome = recordPostToolUse({
				command: input.command,
				cwd: input.cwd ?? null,
				sessionId: input.sessionId,
				toolResponseStdout: input.toolResponseStdout,
				env,
			})
			if (outcome === 'some-unrecorded') {
				io.writeStdout(
					`${formatPostToolUseContextJson(UNRECORDED_FOLDER_MESSAGE)}\n`,
				)
			}
			return 0
		}

		if (
			input.eventName !== undefined &&
			input.eventName !== 'PreToolUse'
		) {
			return 0
		}

		const slug = toSessionSlug(input.sessionId)
		const recordedEntries =
			slug === null
				? []
				: readSessionLedger(resolveSessionsDir(env), slug)

		const verdict = checkDeleteCommand({
			command: input.command,
			cwd: input.cwd ?? null,
			env,
			recordedEntries,
		})
		if (verdict.decision === 'refuse') {
			return emitRefusal(verdict.cause, verdict.repair, harness, io)
		}
		return 0
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		return emitRefusal(
			`Refused due to delete-safety internal error (${detail}).`,
			TEMP_ROOT_REPAIR_LINE,
			harness,
			io,
		)
	}
}

if (import.meta.main) {
	process.exitCode = await runDeleteSafetyHook()
}
