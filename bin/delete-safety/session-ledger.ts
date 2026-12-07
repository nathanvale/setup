import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import {
	resolveLocalCanonicalPath,
	resolveRemoteCanonicalPath,
} from './temp-root'

export type SessionSlug = string & { readonly __brand: 'SessionSlug' }

export interface LedgerEntry {
	readonly host: string
	readonly path: string
}

const SESSION_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/

function isSessionSlug(value: string): value is SessionSlug {
	return SESSION_SLUG_PATTERN.test(value)
}

export function toSessionSlug(raw: string | undefined): SessionSlug | null {
	if (typeof raw !== 'string') return null
	const reduced = raw
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+|-+$/g, '')
	return isSessionSlug(reduced) ? reduced : null
}

function resolveStateHome(
	env: Readonly<Record<string, string | undefined>>,
): string {
	const xdg = env.XDG_STATE_HOME
	if (typeof xdg === 'string' && xdg.length > 0 && isAbsolute(xdg)) {
		return xdg
	}
	const home =
		typeof env.HOME === 'string' && env.HOME.length > 0 && isAbsolute(env.HOME)
			? env.HOME
			: homedir()
	return join(home, '.local', 'state')
}

export function resolveSessionsDir(
	env: Readonly<Record<string, string | undefined>>,
): string {
	return join(
		resolveStateHome(env),
		'my-agent-dojo',
		'delete-safety',
		'sessions',
	)
}

function ensurePrivateDirChain(targetDir: string): boolean {
	const missing: string[] = []
	let current = targetDir
	while (!existsSync(current)) {
		missing.unshift(current)
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
	try {
		if (existsSync(current) && !lstatSync(current).isDirectory()) {
			return false
		}
		for (const dir of missing) {
			mkdirSync(dir, { mode: 0o700 })
			chmodSync(dir, 0o700)
		}
		return true
	} catch {
		return false
	}
}

function parseLedgerLine(line: string): LedgerEntry | null {
	let parsed: unknown
	try {
		parsed = JSON.parse(line)
	} catch {
		return null
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return null
	}
	const host: unknown = Reflect.get(parsed, 'host')
	const pathValue: unknown = Reflect.get(parsed, 'path')
	if (
		typeof host !== 'string' ||
		host.length === 0 ||
		typeof pathValue !== 'string' ||
		!isAbsolute(pathValue)
	) {
		return null
	}
	const canonicalPath =
		host === 'local'
			? resolveLocalCanonicalPath(pathValue)
			: resolveRemoteCanonicalPath(pathValue)
	return { host, path: canonicalPath }
}

export function readSessionLedger(
	sessionsDir: string,
	slug: SessionSlug,
): readonly LedgerEntry[] {
	const filePath = join(sessionsDir, `${slug}.jsonl`)
	try {
		const stat = lstatSync(filePath)
		if (!stat.isFile() || stat.isSymbolicLink()) return []
	} catch {
		return []
	}
	let raw: string
	try {
		raw = readFileSync(filePath, 'utf8')
	} catch {
		return []
	}
	const entries: LedgerEntry[] = []
	for (const line of raw.split('\n')) {
		const trimmed = line.trim()
		if (trimmed.length === 0) continue
		const entry = parseLedgerLine(trimmed)
		if (entry === null) return []
		entries.push(entry)
	}
	return entries
}

export function appendSessionLedgerEntries(
	sessionsDir: string,
	slug: SessionSlug,
	entries: readonly LedgerEntry[],
): void {
	if (entries.length === 0) return
	if (!ensurePrivateDirChain(sessionsDir)) return
	const filePath = join(sessionsDir, `${slug}.jsonl`)
	try {
		if (existsSync(filePath)) {
			const stat = lstatSync(filePath)
			if (!stat.isFile() || stat.isSymbolicLink()) return
		}
		const flags =
			constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_APPEND |
			constants.O_NOFOLLOW
		const fd = openSync(filePath, flags, 0o600)
		try {
			fchmodSync(fd, 0o600)
			const recordedAt = new Date().toISOString()
			for (const entry of entries) {
				const row = JSON.stringify({
					host: entry.host,
					path: entry.path,
					recordedAt,
				})
				writeSync(fd, `${row}\n`)
			}
		} finally {
			closeSync(fd)
		}
	} catch {
		return
	}
}
