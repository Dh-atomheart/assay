import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AgentEvent, AssistantMessage } from "../src/core/types.ts";
import { applyEvent, verbFor, type Activity } from "../src/ui/activity.ts";

const idle: Activity = { label: "Thinking" };

function assistant(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		model: "m",
		provider: "p",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("activity labels", () => {
	test("starts by thinking and follows the model's stream", () => {
		assert.equal(applyEvent(idle, { type: "turn_start", turn: 1 }).label, "Thinking");
		assert.equal(
			applyEvent(idle, {
				type: "message_update",
				delta: { type: "thinking_delta", text: "…" },
				message: assistant(),
			}).label,
			"Thinking",
		);
		assert.equal(
			applyEvent(idle, {
				type: "message_update",
				delta: { type: "text_delta", text: "hi" },
				message: assistant(),
			}).label,
			"Responding",
		);
	});

	test("names the tool that is running", () => {
		const reading = applyEvent(idle, {
			type: "tool_start",
			toolCallId: "1",
			name: "Read",
			arguments: { path: "a.ts" },
			summary: "Read(a.ts)",
		});
		assert.deepEqual(reading, { label: "Reading", detail: "Read(a.ts)" });

		const delegating = applyEvent(idle, {
			type: "tool_start",
			toolCallId: "2",
			name: "Task",
			arguments: {},
			summary: "Task(explore)",
		});
		assert.equal(delegating.label, "Delegating");

		assert.equal(verbFor("SomethingNew"), "Tooling");
	});

	test("shows the last line of command output, then returns to thinking", () => {
		const running: Activity = { label: "Running", detail: "Bash(npm test)" };
		const streamed = applyEvent(running, {
			type: "tool_update",
			toolCallId: "1",
			name: "Bash",
			update: { content: [{ type: "text", text: "building\ntest 12 passed\n" }] },
		});
		assert.equal(streamed.label, "Running");
		assert.equal(streamed.detail, "test 12 passed");

		const after = applyEvent(streamed, {
			type: "tool_end",
			toolCallId: "1",
			name: "Bash",
			result: { content: [] },
			isError: false,
			durationMs: 10,
		});
		assert.deepEqual(after, { label: "Thinking" });
	});

	test("compaction is its own phase", () => {
		assert.equal(applyEvent(idle, { type: "compaction_start" }).label, "Compacting");
		assert.equal(applyEvent({ label: "Compacting" }, { type: "compaction_end", summary: "", removed: 3, kept: 2 }).label, "Thinking");
	});

	test("unrelated events leave the label alone", () => {
		const activity: Activity = { label: "Reading", detail: "Read(a.ts)" };
		assert.deepEqual(applyEvent(activity, { type: "message_start", message: assistant() }), activity);
	});
});
