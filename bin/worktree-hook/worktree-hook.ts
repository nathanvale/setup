import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gitChildEnvironment } from '../git-safety/git-utils'

type WorktreeHookEvent = 'create' | 'remove'

interface RegisteredWorktree {
	readonly path: string
	readonly branch: string | null
}

interface WorktreeListing {
	readonly mainCheckout: string
	readonly worktrees: readonly RegisteredWorktree[]
}

interface GitResult {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
}

const GIT_TIMEOUT_MS = 50_000
const BRANCH_REF_PREFIX = 'refs/heads/'
const INSPECT_REPAIR =
	'Repair: inspect it with git status and git log, then keep it, or finish and merge the work before removing it.'

class WorktreeHookRefusal extends Error {
	constructor(cause: string, repair: string) {
		super(`${cause}\n${repair}`)
		this.name = 'WorktreeHookRefusal'
	}
}

function runGit(cwd: string, args: readonly string[]): GitResult {
	const result = Bun.spawnSync(['git', ...args], {
		cwd,
		env: gitChildEnvironment(process.env),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: GIT_TIMEOUT_MS,
		killSignal: 'SIGKILL',
	})
	return {
		exitCode: result.exitCode ?? 1,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString().trim(),
	}
}

function requireGit(
	cwd: string,
	args: readonly string[],
	repair: string,
): string {
	const result = runGit(cwd, args)
	if (result.exitCode !== 0) {
		throw new WorktreeHookRefusal(
			`git ${args.slice(0, 2).join(' ')} failed (exit ${result.exitCode}): ${result.stderr}`,
			repair,
		)
	}
	return result.stdout
}

function canonicalPath(path: string): string {
	const absolute = resolve(path)
	try {
		return realpathSync(absolute)
	} catch {
		return absolute
	}
}

function parseWorktreeEntry(entry: string): RegisteredWorktree | null {
	const fields = entry.split('\0')
	const path = fields
		.find((field) => field.startsWith('worktree '))
		?.slice('worktree '.length)
	if (path === undefined) return null
	const ref = fields
		.find((field) => field.startsWith('branch '))
		?.slice('branch '.length)
	return {
		path,
		branch: ref?.startsWith(BRANCH_REF_PREFIX)
			? ref.slice(BRANCH_REF_PREFIX.length)
			: null,
	}
}

function listWorktrees(cwd: string): WorktreeListing {
	const raw = requireGit(
		cwd,
		['worktree', 'list', '--porcelain', '-z'],
		'Repair: run the session from inside a Git repository.',
	)
	const worktrees = raw
		.split('\0\0')
		.map(parseWorktreeEntry)
		.filter((worktree) => worktree !== null)
	return { mainCheckout: worktrees[0]?.path ?? cwd, worktrees }
}

function readRemoteDefaultRef(mainCheckout: string): string | null {
	const symbolic = runGit(mainCheckout, [
		'symbolic-ref',
		'--quiet',
		'--short',
		'refs/remotes/origin/HEAD',
	])
	const ref = symbolic.stdout.trim()
	return symbolic.exitCode === 0 && ref.length > 0 ? ref : null
}

function toWorktreeFolderName(name: string): string {
	return (
		name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'branch'
	)
}

function reopenWorktree(path: string, mainCheckout: string): string {
	const ownedRoot = `${canonicalPath(join(mainCheckout, '.worktrees'))}/`
	if (!canonicalPath(path).startsWith(ownedRoot)) {
		throw new WorktreeHookRefusal(
			`The branch is already checked out at ${path}, outside .worktrees/.`,
			'Repair: work there, or choose another worktree name.',
		)
	}
	if (!existsSync(path)) {
		throw new WorktreeHookRefusal(
			`Git still registers ${path}, but the folder is missing.`,
			'Repair: run git worktree prune, then try again.',
		)
	}
	return path
}

function createWorktree(cwd: string, name: string): string {
	const { mainCheckout, worktrees } = listWorktrees(cwd)
	const existing = worktrees.find((worktree) => worktree.branch === name)
	if (existing !== undefined) return reopenWorktree(existing.path, mainCheckout)
	const path = join(mainCheckout, '.worktrees', toWorktreeFolderName(name))
	const defaultRef = readRemoteDefaultRef(mainCheckout)
	const isUsableBase =
		defaultRef !== null &&
		runGit(mainCheckout, ['rev-parse', '--verify', '--quiet', defaultRef])
			.exitCode === 0
	requireGit(
		mainCheckout,
		['worktree', 'add', '-b', name, path, isUsableBase ? defaultRef : 'HEAD'],
		'Repair: choose a worktree name that no branch or folder uses yet.',
	)
	return path
}

function isProtectedBranch(branch: string, defaultBranch: string): boolean {
	return (
		['main', 'master', defaultBranch].includes(branch) ||
		branch.startsWith('release/') ||
		branch.startsWith('prod/')
	)
}

function refuseUnfinishedWork(
	mainCheckout: string,
	path: string,
	branch: string,
): void {
	const defaultBranch = readRemoteDefaultRef(mainCheckout)?.replace(
		/^origin\//,
		'',
	)
	if (defaultBranch === undefined) {
		throw new WorktreeHookRefusal(
			`evidence_unreliable: origin names no default branch, so ${branch} cannot be shown to be merged.`,
			'Repair: run git remote set-head origin --auto, then try again.',
		)
	}
	if (isProtectedBranch(branch, defaultBranch)) {
		throw new WorktreeHookRefusal(
			`protected_branch: ${branch} is a protected branch.`,
			'Repair: leave it in place.',
		)
	}
	const status = requireGit(
		path,
		['status', '--porcelain', '--untracked-files=normal'],
		INSPECT_REPAIR,
	)
	if (status.trim().length > 0) {
		throw new WorktreeHookRefusal(
			`dirty: ${path} has uncommitted or untracked files.`,
			INSPECT_REPAIR,
		)
	}
	const shallow = runGit(mainCheckout, ['rev-parse', '--is-shallow-repository'])
	const merged = runGit(mainCheckout, [
		'merge-base',
		'--is-ancestor',
		`${BRANCH_REF_PREFIX}${branch}`,
		`${BRANCH_REF_PREFIX}${defaultBranch}`,
	])
	if (shallow.stdout.trim() !== 'false' || merged.exitCode !== 0) {
		throw new WorktreeHookRefusal(
			`evidence_unreliable: ${branch} has commits that ${defaultBranch} is not shown to contain.`,
			INSPECT_REPAIR,
		)
	}
}

function removeWorktree(cwd: string, requestedPath: string): void {
	const { mainCheckout, worktrees } = listWorktrees(cwd)
	const target = worktrees.find(
		(worktree) => canonicalPath(worktree.path) === canonicalPath(requestedPath),
	)
	if (target === undefined) {
		throw new WorktreeHookRefusal(
			`${requestedPath} is not a registered worktree.`,
			'Repair: run git worktree list and use a path it names.',
		)
	}
	if (target.branch === null) {
		throw new WorktreeHookRefusal(
			`${requestedPath} is detached, so no branch keeps its commits.`,
			'Repair: inspect it, then remove it with git worktree remove.',
		)
	}
	const { path, branch } = target
	refuseUnfinishedWork(mainCheckout, path, branch)
	const branchRef = `${BRANCH_REF_PREFIX}${branch}`
	const head = requireGit(
		mainCheckout,
		['rev-parse', '--verify', branchRef],
		INSPECT_REPAIR,
	).trim()
	requireGit(
		mainCheckout,
		[
			'update-ref',
			`refs/agent-worktree/backups/${toWorktreeFolderName(branch)}/${head}`,
			head,
		],
		'Repair: nothing was removed; fix the ref error, then try again.',
	)
	requireGit(mainCheckout, ['worktree', 'remove', path], INSPECT_REPAIR)
	requireGit(
		mainCheckout,
		['branch', '-D', branch],
		`Repair: the folder is gone and the branch remains; inspect ${branch} before deleting it.`,
	)
}

function readPayloadText(payload: unknown, key: string): string {
	const value: unknown =
		typeof payload === 'object' && payload !== null
			? Reflect.get(payload, key)
			: undefined
	if (typeof value !== 'string' || value.length === 0) {
		throw new WorktreeHookRefusal(
			`The hook payload has no ${key} text.`,
			'Repair: check which hook event the settings file connects to this script.',
		)
	}
	return value
}

function parsePayload(raw: string): unknown {
	try {
		return JSON.parse(raw)
	} catch {
		throw new WorktreeHookRefusal(
			'The hook payload is not valid JSON.',
			'Repair: let Claude Code run this hook, or send it a JSON payload.',
		)
	}
}

function parseHookEvent(value: string | undefined): WorktreeHookEvent {
	if (value === 'create' || value === 'remove') return value
	throw new WorktreeHookRefusal(
		'The hook needs to know which event it serves.',
		'Repair: pass create or remove as its only argument.',
	)
}

async function runWorktreeHook(): Promise<number> {
	try {
		const event = parseHookEvent(process.argv[2])
		const payload = parsePayload(await Bun.stdin.text())
		const cwd = readPayloadText(payload, 'cwd')
		if (event === 'create') {
			const path = createWorktree(cwd, readPayloadText(payload, 'name'))
			process.stdout.write(`${path}\n`)
		} else {
			removeWorktree(cwd, readPayloadText(payload, 'worktree_path'))
		}
		return 0
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		process.stderr.write(`Worktree hook refused: ${reason}\n`)
		return 1
	}
}

process.exitCode = await runWorktreeHook()
