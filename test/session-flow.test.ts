import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { printSessionHistory } from "../src/app/repl.ts";
import { SessionStore } from "../src/session/index.ts";
import { Screen } from "../src/ui/screen.ts";
import { createTheme } from "../src/ui/theme.ts";

function fakeStream(): { stream: NodeJS.WriteStream; output(): string } {
	let written = "";
	const stream = {
		isTTY: false,
		columns: 80,
		destroyed: false,
		write: (text: string) => {
			written += text;
			return true;
		},
	} as unknown as NodeJS.WriteStream;
	return { stream, output: () => written };
}

describe("session files", () => {
	test("a session is not written until it has something to say", async () => {
		const dir = await mkdtemp(join(tmpdir(), "assay-session-flow-"));
		const store = SessionStore.create(process.cwd(), { dir });

		assert.equal(existsSync(store.path), false, "launching alone must not create a file");

		store.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
		assert.equal(existsSync(store.path), true);
		// The meta head is written before the first real entry.
		assert.equal(store.entries()[0]?.type, "meta");
	});

	test("pruneEmpty removes sessions without messages and keeps the rest", async () => {
		const dir = await mkdtemp(join(tmpdir(), "assay-session-prune-"));
		const used = SessionStore.create(process.cwd(), { dir });
		used.appendMessage({ role: "user", content: [{ type: "text", text: "keep me" }], timestamp: Date.now() });

		const titled = SessionStore.create(process.cwd(), { dir });
		titled.setTitle("only a title");

		const removed = SessionStore.pruneEmpty(process.cwd(), { dir });
		assert.equal(removed, 1);
		assert.equal(existsSync(used.path), true);
		assert.equal(existsSync(titled.path), false);
	});
});

describe("resume recap", () => {
	test("replays the whole conversation, not a recap", async () => {
		const dir = await mkdtemp(join(tmpdir(), "assay-session-recap-"));
		const store = SessionStore.create(process.cwd(), { dir });
		store.setTitle("refactor the parser");
		store.appendMessage({ role: "user", content: [{ type: "text", text: "fix the failing test" }], timestamp: Date.now() });
		store.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "Read", arguments: { path: "tokenizer.ts" } }],
			model: "m",
			provider: "p",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		store.appendMessage({
			role: "tool",
			toolCallId: "call_1",
			toolName: "Read",
			content: [{ type: "text", text: "1→export const x = 1;" }],
			isError: false,
			timestamp: Date.now(),
		});
		store.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "found it in tokenizer.ts" }],
			model: "m",
			provider: "p",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
			timestamp: Date.now(),
		});

		const out = fakeStream();
		const screen = new Screen({ out: out.stream, width: () => 80 });
		printSessionHistory(screen, store, createTheme("none"));

		const text = out.output();
		assert.match(text, /refactor the parser/);
		assert.match(text, /4 messages/);
		assert.match(text, /▌ fix the failing test/, "user turns keep their gutter");
		assert.match(text, /⏺ Read\(tokenizer\.ts\)/, "tool calls are part of the replay");
		assert.match(text, /found it in tokenizer\.ts/);
		assert.match(text, /end of history/);
		assert.doesNotMatch(text, /\(no text\)/);
	});
});

test("the command list offers /new alongside /clear and /resume", async () => {
	const { COMMANDS } = await import("../src/app/repl.ts");
	const names = COMMANDS.map((command) => command.name);
	assert.ok(names.includes("new"));
	assert.ok(names.includes("clear"));
	assert.ok(names.includes("resume"));
});
