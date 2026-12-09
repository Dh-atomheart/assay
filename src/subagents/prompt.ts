/**
 * Compose the system prompt for a subagent run.
 *
 * The child starts with an empty transcript. Everything it knows must be in
 * this string: the definition body (its domain instructions), the parent's
 * task, the working directory, the tool restriction, and the hard rules that
 * make the report usable. Stating the isolation explicitly matters — models
 * otherwise assume they can "see" the previous conversation and under-report.
 */

import type { AgentDefinition } from "./definitions.ts";

const WRITE_TOOLS = new Set(["Edit", "Write", "Bash"]);

export function buildSubagentPrompt(
	definition: AgentDefinition,
	task: string,
	cwd: string,
): string {
	const trimmedTask = task.trim();
	const toolRule =
		definition.tools === "*"
			? "You may use any tool the runtime provides."
			: `You may use only these tools: ${definition.tools.join(", ")}. Calls to any other tool will fail.`;

	// A definition with no write-capable tool is read-only in practice. Say so
	// once, plainly, because the tool list alone is easy to skim past.
	const readOnly =
		definition.tools !== "*" && !definition.tools.some((tool) => WRITE_TOOLS.has(tool));

	const sections: string[] = [
		`# Subagent: ${definition.name}`,
		definition.description,
		"",
		"## Your instructions",
		definition.body.trim() || `You are the "${definition.name}" subagent for assay.`,
		"",
		"## Environment",
		`Working directory: ${cwd}`,
		toolRule,
	];

	if (readOnly) {
		sections.push(
			"This assignment is read-only: do not create, modify, or delete files, and do not change system state.",
		);
	}

	sections.push(
		"",
		"## Task",
		trimmedTask || "(No task was provided. Report that the task is missing.)",
		"",
		"## Rules",
		"- You have no access to the parent conversation, its transcript, or any earlier messages. This prompt is your entire context; do not assume information that is not written here.",
		"- Do not ask the user questions. There is no interactive user in this run: decide, make reasonable assumptions, and state them in your report.",
		"- Stay strictly in scope. Do not refactor or investigate unrelated code, even if you notice something interesting. Mention it briefly in the report instead.",
		"- Work directly and efficiently. Use parallel tool calls when they are independent.",
		"- Your final message is the report the parent will read. Return findings directly, not a description of what you did.",
		"- Reference every file you mention as `path/to/file.ts:42` so the parent can jump to it.",
		"- Be concise. No preamble, no restating the task, no filler. If the task is impossible, say what blocked it and what would unblock it.",
	);

	return sections.join("\n");
}
