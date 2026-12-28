import { splitShellSegments } from '../git-safety/shell-tokenizer'
import {
	extractAssignment,
	findMktempDirSpecs,
	unwrapSubstitutionBody,
} from './delete-command'

function findMktempVariableNames(command: string): readonly string[] {
	return splitShellSegments(command).segments.flatMap((segment) => {
		const assignment = extractAssignment(segment)
		if (assignment === null) return []
		const body = unwrapSubstitutionBody(assignment.rawValue)
		if (body === null || findMktempDirSpecs(body).length === 0) return []
		return [assignment.name]
	})
}

function deletesVariable(command: string, name: string): boolean {
	return new RegExp(
		`\\b(?:rm|rmdir)\\s[^\\n;&|]*\\$(?:${name}\\b|\\{${name}\\})["']*(?=[\\s;&|)]|$)`,
	).test(command)
}

export function countKeptMktempFolders(command: string): number {
	const deletedCount = findMktempVariableNames(command).filter((name) =>
		deletesVariable(command, name),
	).length
	return findMktempDirSpecs(command).length - deletedCount
}
