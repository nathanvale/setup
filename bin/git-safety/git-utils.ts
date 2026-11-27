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
