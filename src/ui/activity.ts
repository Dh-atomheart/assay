/**
 * The one-line activity shown while the agent is busy.
 *
 * "Working" tells the user nothing. The label follows the event stream instead:
 * thinking, responding, and a verb per tool (Reading, Running, Delegating…).
 * Keeping this a pure function makes the mapping testable without a terminal.
 */

import type { AgentEvent } from "../core/types.ts";

export interface Activity {
	/** Verb shown next to the spinner, e.g. "Thinking". */
	label: string;
	/** Optional object: a tool summary or the last line of command output. */
	detail?: string;
}

const TOOL_VERBS: Record<string, string> = {
	Read: "Reading",
	Write: "Writing",
	Edit: "Editing",
	Bash: "Running",
	Grep: "Searching",
	Glob: "Searching",
	LS: "Listing",
	WebFetch: "Fetching",
	Task: "Delegating",
	TodoWrite: "Planning",
	Skill: "Loading skill",
};

export const IDLE_ACTIVITY: Activity = { label: "Thinking" };

export function verbFor(tool: string): string {
	return TOOL_VERBS[tool] ?? "Tooling";
}

/** Fold one event into the current activity. Unknown events change nothing. */
export function applyEvent(activity: Activity, event: AgentEvent): Activity {
	switch (event.type) {
		case "agent_start":
		case "turn_start":
			return { label: "Thinking" };
		case "compaction_start":
			return { label: "Compacting" };
		case "compaction_end":
			return { label: "Thinking" };
		case "message_update":
			if (event.delta.type === "thinking_delta") return { label: "Thinking" };
			if (event.delta.type === "text_delta") return { label: "Responding" };
			return activity;
		case "tool_start":
			return { label: verbFor(event.name), detail: event.summary };
		case "tool_update": {
			if (event.name !== "Bash") return activity;
			const text = event.update.content
				.map((block) => (block.type === "text" ? block.text : ""))
				.join("")
				.trimEnd();
			const last = text
				.split("\n")
				.filter((line) => line.trim().length > 0)
				.pop();
			return {
				label: activity.label,
				detail: last === undefined ? activity.detail : last.length > 52 ? `${last.slice(0, 51)}…` : last,
			};
		}
		case "tool_end":
			return { label: "Thinking" };
		default:
			return activity;
	}
}
