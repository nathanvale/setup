export interface RunGitOptions {

	cwd?: string | undefined

	stderr?: 'pipe' | 'ignore'

	trim?: boolean
}

export interface RunGitResult {
	stdout: string
	exitCode: number
}

export async function runGit(
	args: string[],
	options?: RunGitOptions,
): Promise<RunGitResult> {
	const cwd = options?.cwd
	const stderr = options?.stderr ?? 'ignore'
	const trim = options?.trim ?? true

	const proc = Bun.spawn(['git', ...args], {
		...(cwd !== undefined ? { cwd } : {}),
		stdout: 'pipe',
		stderr,
	})

	const [rawStdout, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		proc.exited,
	])
	return { stdout: trim ? rawStdout.trim() : rawStdout, exitCode }
}

export async function getCurrentBranch(cwd?: string): Promise<string | null> {
	try {
		const result = await runGit(['branch', '--show-current'], { cwd })
		if (result.exitCode !== 0) {
			return null
		}
		return result.stdout || null
	} catch {
		return null
	}
}

export async function isGitRepo(cwd: string): Promise<boolean> {
	const { exitCode } = await runGit(['rev-parse', '--git-dir'], { cwd })
	return exitCode === 0
}

const GIT_LOCATION_OVERRIDES: readonly string[] = [
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_INDEX_FILE',
	'GIT_OBJECT_DIRECTORY',
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_COMMON_DIR',
	'GIT_CEILING_DIRECTORIES',
	'GIT_DISCOVERY_ACROSS_FILESYSTEM',
	'GIT_PREFIX',
	'GIT_NAMESPACE',
]

const GIT_CHILD_HARDENING: Readonly<Record<string, string>> = {
	GIT_OPTIONAL_LOCKS: '0',
	GIT_TERMINAL_PROMPT: '0',
	GIT_NO_LAZY_FETCH: '1',
	GIT_NO_REPLACE_OBJECTS: '1',
}

export function gitChildEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
	return {
		...Object.fromEntries(
			Object.entries(env).filter(
				([name]) => !GIT_LOCATION_OVERRIDES.includes(name),
			),
		),
		...GIT_CHILD_HARDENING,
	}
}
