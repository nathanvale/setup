function parseProtectedBranchesEnv(): string[] {
	const raw = process.env.CLAUDE_PROTECTED_BRANCHES
	if (!raw) return []
	return raw
		.split(',')
		.map((b) => b.trim())
		.filter(Boolean)
}

const defaults = ['main', 'master']
const configured = parseProtectedBranchesEnv()
export const PROTECTED_BRANCHES: readonly string[] =
	configured.length > 0 ? configured : defaults

export type PullRequestRefusalId =
	| 'draft-pull-request'
	| 'rebase-pull-request'

export type PullRequestAction = 'create' | 'merge'

export interface PullRequestPolicyRule {
	readonly id: PullRequestRefusalId
	readonly action: PullRequestAction
	readonly longFlags: readonly string[]
	readonly shortFlags: readonly string[]
	readonly optionsWithValue: ReadonlySet<string>
	readonly reason: string
	readonly saferWay: string
}

export const GH_GLOBAL_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
	'-R',
	'--repo',
	'--hostname',
])

export const PULL_REQUEST_POLICY_RULES: readonly PullRequestPolicyRule[] = [
	{
		id: 'draft-pull-request',
		action: 'create',
		longFlags: ['--draft'],
		shortFlags: ['d'],
		optionsWithValue: new Set([
			'-a',
			'--assignee',
			'-B',
			'--base',
			'-b',
			'--body',
			'-F',
			'--body-file',
			'-H',
			'--head',
			'-l',
			'--label',
			'-m',
			'--milestone',
			'-p',
			'--project',
			'--recover',
			'-R',
			'--repo',
			'-r',
			'--reviewer',
			'-T',
			'--template',
			'-t',
			'--title',
			'--hostname',
		]),
		reason: 'Never open a draft pull request because review bots skip drafts.',
		saferWay:
			'Open it ready with gh pr create (without --draft), or mark an existing draft ready with gh pr ready <n>.',
	},
	{
		id: 'rebase-pull-request',
		action: 'merge',
		longFlags: ['--rebase'],
		shortFlags: ['r'],
		optionsWithValue: new Set([
			'-A',
			'--author-email',
			'-b',
			'--body',
			'-F',
			'--body-file',
			'--match-head-commit',
			'-R',
			'--repo',
			'-t',
			'--subject',
			'--hostname',
		]),
		reason:
			"Never rebase-merge a pull request; merge by the repository's method (squash or merge commit).",
		saferWay:
			'Merge with gh pr merge --squash or gh pr merge --merge instead.',
	},
] as const satisfies readonly PullRequestPolicyRule[]
