import { splitShellWords } from '../git-safety/shell-tokenizer'

const NAMED_VARIABLE_PATTERN =
	/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g

export function readLiteralAssignmentValue(rawValue: string): string | null {
	if (/[$`]/.test(rawValue)) return null
	if (rawValue.trim().length === 0) return ''
	const words = splitShellWords(rawValue)
	if (words.length !== 1) return null
	const [value] = words
	if (value === undefined || /\s/.test(value)) return null
	return value
}

export function substituteKnownVariables(
	word: string,
	knownValues: ReadonlyMap<string, string>,
): string | null {
	let substituted = false
	const result = word.replace(
		NAMED_VARIABLE_PATTERN,
		(whole, braced: string | undefined, plain: string | undefined) => {
			const value = knownValues.get(braced ?? plain ?? '')
			if (value === undefined) return whole
			substituted = true
			return value
		},
	)
	return substituted ? result : null
}
