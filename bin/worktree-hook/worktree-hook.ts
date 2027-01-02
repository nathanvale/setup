import { existsSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gitChildEnvironment } from '../git-safety/git-utils'

type WorktreeHookEvent = 'create' | 'remove'

interface RegisteredWorktree {
	readonly path: string
	readonly branch: string | null
	readonly lockedReason: string | null
	readonly isBare: boolean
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
	if (!existsSync(cwd)) {
		throw new WorktreeHookRefusal(
			`The folder ${cwd} does not exist.`,
			'Repair: run git worktree list; if Git still lists it, run git worktree prune.',
		)
	}
	if (!statSync(cwd).isDirectory()) {
		throw new WorktreeHookRefusal(
			`${cwd} is not a folder.`,
			'Repair: run the session from inside a Git repository.',
		)
	}
	const result = Bun.spawnSync(['git', ...args], {
		cwd,
		env: gitChildEnvironment(process.env),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: GIT_TIMEOUT_MS,
		killSignal: 'SIGKILL',
	})
	if (result.exitedDueToTimeout) {
		throw new WorktreeHookRefusal(
			`git ${args.slice(0, 2).join(' ')} did not finish within ${GIT_TIMEOUT_MS} ms and was stopped.`,
			'Repair: run git worktree list, inspect what was left behind, then run the same git command by hand.',
		)
	}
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
	const readField = (name: string): string | null => {
		const field = fields.find(
			(candidate) => candidate === name || candidate.startsWith(`${name} `),
		)
		return field === undefined ? null : field.slice(name.length + 1)
	}
	const path = readField('worktree')
	if (path === null) return null
	const ref = readField('branch')
	return {
		path,
		branch: ref?.startsWith(BRANCH_REF_PREFIX)
			? ref.slice(BRANCH_REF_PREFIX.length)
			: null,
		lockedReason: readField('locked'),
		isBare: readField('bare') !== null,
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
	const main = worktrees[0]
	if (main === undefined || main.isBare) {
		throw new WorktreeHookRefusal(
			`${cwd} belongs to a bare repository, which has no main checkout to hold .worktrees/.`,
			'Repair: use git worktree directly, or work from an ordinary clone.',
		)
	}
	return { mainCheckout: main.path, worktrees }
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

function hasIndex(path: string): boolean {
	const index = requireGit(
		path,
		['rev-parse', '--path-format=absolute', '--git-path', 'index'],
		'Repair: run git worktree repair, then try again.',
	)
	return existsSync(index.trim())
}

function reopenWorktree(
	{ path, lockedReason }: RegisteredWorktree,
	mainCheckout: string,
): string {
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
	if (lockedReason === 'initializing' || !hasIndex(path)) {
		throw new WorktreeHookRefusal(
			`Git never finished creating ${path}, so its files are incomplete.`,
			`Repair: inspect it, then run git worktree unlock and git worktree remove on ${path}.`,
		)
	}
	return path
}

function createWorktree(cwd: string, name: string): string {
	const { mainCheckout, worktrees } = listWorktrees(cwd)
	const existing = worktrees.find((worktree) => worktree.branch === name)
	if (existing !== undefined) return reopenWorktree(existing, mainCheckout)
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

function refuseSharedWorktree(
	target: RegisteredWorktree,
	worktrees: readonly RegisteredWorktree[],
): void {
	const { path, branch, lockedReason } = target
	if (lockedReason !== null) {
		throw new WorktreeHookRefusal(
			`${path} is locked${lockedReason === '' ? '' : ` (${lockedReason})`}.`,
			'Repair: find out who locked it, then run git worktree unlock.',
		)
	}
	const others = worktrees.filter((worktree) => worktree !== target)
	const twin = others.find((worktree) => worktree.branch === branch)
	if (twin !== undefined) {
		throw new WorktreeHookRefusal(
			`checked_out_elsewhere: ${twin.path} has ${branch} checked out too.`,
			'Repair: switch one of the two worktrees to another branch first.',
		)
	}
	const folder = `${canonicalPath(path)}/`
	const nested = others.find((worktree) =>
		canonicalPath(worktree.path).startsWith(folder),
	)
	if (nested !== undefined) {
		throw new WorktreeHookRefusal(
			`${path} holds another worktree at ${nested.path}.`,
			'Repair: move or remove the inner worktree first.',
		)
	}
}

function refuseUnfinishedWork(
	mainCheckout: string,
	path: string,
	branch: string,
	head: string,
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
		head,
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
	const branchRef = `${BRANCH_REF_PREFIX}${branch}`
	const head = requireGit(
		mainCheckout,
		['rev-parse', '--verify', branchRef],
		INSPECT_REPAIR,
	).trim()
	refuseUnfinishedWork(mainCheckout, path, branch, head)
	refuseSharedWorktree(target, worktrees)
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
		['update-ref', '-d', branchRef, head],
		`Repair: the folder is gone and the branch remains, with commits made during the removal; inspect ${branch} before deleting it.`,
	)
	runGit(mainCheckout, ['config', '--remove-section', `branch.${branch}`])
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
