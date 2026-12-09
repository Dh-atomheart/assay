import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { AssistantMessage, Message, UserMessage } from "../src/core/types.ts";
import { EMPTY_USAGE } from "../src/core/types.ts";
import { SessionStore } from "../src/session/index.ts";

const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "assay-session-"));
	roots.push(root);
	return root;
}

function user(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		model: "mock",
		provider: "mock",
		usage: { ...EMPTY_USAGE },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function setup(): { cwd: string; dir: string; store: SessionStore } {
	const cwd = tempRoot();
	const dir = join(cwd, "sessions");
	const store = SessionStore.create(cwd, { dir });
	return { cwd, dir, store };
}

/** Compare transcripts by role and text; timestamps are intentionally ignored. */
function transcript(messages: Message[]): string[] {
	return messages.map((message) => {
		if (message.role === "system") return "system";
		const text = message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		return `${message.role}:${text}`;
	});
}

after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("SessionStore persistence", () => {
	it("creates a session with a meta entry and reopens it", () => {
		const { cwd, dir, store } = setup();
		// Nothing is written until the first entry: an unused session is not a file.
		assert.equal(store.load().length, 0);

		const entry = store.appendMessage(user("hello"));
		assert.equal(store.load().length, 2, "the meta head precedes the first message");
		assert.equal(store.load()[0]!.type, "meta");
		assert.equal(store.load()[0]!.parentId, null);
		assert.equal(entry.parentId, store.load()[0]!.id);

		const reopened = SessionStore.open(store.id, cwd, { dir });
		assert.equal(reopened.id, store.id);
		assert.equal(reopened.path, store.path);
		assert.equal(reopened.load().length, 2);
		assert.deepEqual(transcript(reopened.messages()), ["user:hello"]);
	});

	it("keeps unknown or torn lines from breaking the rest of the file", () => {
		const { cwd, dir, store } = setup();
		store.appendMessage(user("kept"));
		appendFileSync(store.path, "{not json}\n", "utf8");
		appendFileSync(store.path, JSON.stringify({ nope: true }) + "\n", "utf8");
		store.append({ type: "message", data: null });
		store.appendMessage(user("also kept"));

		const reopened = SessionStore.open(store.id, cwd, { dir });
		// meta + "kept" + the null-data message entry + "also kept"; the two
		// malformed JSON lines are dropped.
		assert.equal(reopened.load().length, 4);
		assert.deepEqual(transcript(reopened.messages()), ["user:kept", "user:also kept"]);
	});

	it("rejects unsafe ids and unknown parents", () => {
		const { cwd, dir, store } = setup();
		assert.throws(() => SessionStore.open("../escape", cwd, { dir }), /Invalid session id/);
		assert.throws(() => store.append({ type: "message", data: user("x"), parentId: "missing" }), /does not exist/);
		assert.throws(() => SessionStore.open("nope", cwd, { dir }), /not found/);
	});
});

describe("SessionStore tree", () => {
	it("replays the branch that ends at a chosen entry", () => {
		const { store } = setup();
		store.appendMessage(user("root"));
		const shared = store.appendMessage(assistant("shared"));
		const left = store.appendMessage(user("left"));
		const right = store.append({ type: "message", data: user("right"), parentId: shared.id });

		assert.deepEqual(
			store.messages(left.id).map((message) => message.role),
			["user", "assistant", "user"],
		);
		assert.deepEqual(transcript(store.messages(right.id).slice(2)), ["user:right"]);
		// The active leaf is whichever entry was appended last.
		assert.deepEqual(transcript(store.messages().slice(2)), ["user:right"]);
		assert.throws(() => store.messages("missing"), /has no entry/);
	});

	it("replays compaction by replacing the summarized prefix with a summary message", () => {
		const { cwd, dir, store } = setup();
		store.appendMessage(user("one"));
		store.appendMessage(assistant("two"));
		const firstKept = store.appendMessage(user("three"));
		store.appendMessage(assistant("four"));
		const compaction = store.append({
			type: "compaction",
			data: { summary: "We did two things.", firstKeptEntryId: firstKept.id, messagesRemoved: 2 },
		});

		const messages = store.messages();
		assert.equal(messages.length, 3);
		const summary = messages[0]!;
		assert.equal(summary.role, "user");
		assert.equal(summary.content[0]!.type, "text");
		const text = summary.content[0]!.type === "text" ? summary.content[0]!.text : "";
		assert.match(text, /This session is continuing from a compacted transcript\. Summary:\nWe did two things\./);
		assert.deepEqual(transcript(messages.slice(1)), ["user:three", "assistant:four"]);

		// The raw history is still on disk: compaction is a node, not a rewrite.
		assert.equal(store.load().length, 6);
		assert.equal(store.load().at(-1)!.id, compaction.id);

		const reopened = SessionStore.open(store.id, cwd, { dir });
		assert.deepEqual(transcript(reopened.messages()), transcript(messages));
	});

	it("derives the kept tail from a kept count when no entry id was recorded", () => {
		const { store } = setup();
		store.appendMessage(user("one"));
		store.appendMessage(assistant("two"));
		store.appendMessage(user("three"));
		store.appendMessage(assistant("four"));
		store.append({ type: "compaction", data: { summary: "Summary only.", kept: 2 } });

		assert.deepEqual(transcript(store.messages()), [
			"user:This session is continuing from a compacted transcript. Summary:\nSummary only.",
			"user:three",
			"assistant:four",
		]);
	});

	it("does not duplicate a summary message the runtime persisted after compaction", () => {
		const { store } = setup();
		store.appendMessage(user("one"));
		store.appendMessage(assistant("two"));
		store.appendMessage(user("three"));
		store.append({ type: "compaction", data: { summary: "Earlier work.", kept: 1 } });
		// What the runtime does: it persists the summary it injected into the
		// live transcript, which replay also derives from the compaction entry.
		store.appendMessage({
			role: "user",
			content: [
				{
					type: "text",
					text: "This session continues from a compacted transcript.\n\n<summary>\nEarlier work.\n</summary>",
				},
			],
			timestamp: Date.now(),
			source: "system",
		});
		store.appendMessage(assistant("continuing"));

		const messages = transcript(store.messages());
		assert.deepEqual(messages, [
			"user:This session is continuing from a compacted transcript. Summary:\nEarlier work.",
			"user:three",
			"assistant:continuing",
		]);
	});

	it("applies only the newest compaction's boundary", () => {
		const { store } = setup();
		store.appendMessage(user("a"));
		store.appendMessage(assistant("b"));
		const keepOne = store.appendMessage(user("c"));
		store.appendMessage(assistant("d"));
		store.append({ type: "compaction", data: { summary: "first", firstKeptEntryId: keepOne.id } });

		store.appendMessage(user("e"));
		const keepTwo = store.appendMessage(assistant("f"));
		store.appendMessage(user("g"));
		store.append({ type: "compaction", data: { summary: "second", firstKeptEntryId: keepTwo.id } });

		const messages = store.messages();
		const text = messages[0]!.role === "user" && messages[0]!.content[0]!.type === "text"
			? messages[0]!.content[0]!.text
			: "";
		assert.match(text, /second/);
		assert.deepEqual(transcript(messages.slice(1)), ["assistant:f", "user:g"]);
	});
});

describe("SessionStore fork and listing", () => {
	it("forks a branch into a new independent session", () => {
		const { store } = setup();
		store.appendMessage(user("root"));
		const shared = store.appendMessage(assistant("shared"));
		store.appendMessage(user("original"));

		const forked = store.fork(shared.id);
		assert.notEqual(forked.id, store.id);
		assert.notEqual(forked.path, store.path);
		assert.equal(forked.load()[0]!.type, "meta");
		assert.deepEqual(transcript(forked.messages()), ["user:root", "assistant:shared"]);

		forked.appendMessage(user("branch"));
		assert.deepEqual(transcript(forked.messages().slice(2)), ["user:branch"]);
		assert.equal(store.messages().length, 3);
	});

	it("lists sessions for a cwd with titles, counts, and latest", () => {
		const root = tempRoot();
		const dir = join(root, "sessions");
		const cwd = join(root, "project");
		const other = join(root, "other");
		rmSync(cwd, { recursive: true, force: true });
		rmSync(other, { recursive: true, force: true });

		const first = SessionStore.create(cwd, { dir, id: "first" });
		first.appendMessage(user("Fix the parser bug in src/parser.ts"));
		first.appendMessage(assistant("Done."));
		first.setTitle("Parser fix");

		const second = SessionStore.create(cwd, { dir, id: "second" });
		second.appendMessage(user("Second session"));

		const elsewhere = SessionStore.create(other, { dir, id: "elsewhere" });
		elsewhere.appendMessage(user("Other project"));

		const infos = SessionStore.list(cwd, { dir });
		assert.deepEqual(infos.map((info) => info.id).sort(), ["first", "second"]);
		const info = infos.find((candidate) => candidate.id === "first")!;
		assert.equal(info.title, "Parser fix");
		assert.equal(info.messageCount, 2);
		assert.equal(info.cwd, cwd);
		assert.ok(info.updatedAt >= info.createdAt);
		assert.ok(info.path.endsWith("first.jsonl"));

		const untitled = infos.find((candidate) => candidate.id === "second")!;
		assert.equal(untitled.title, "Second session");

		assert.equal(SessionStore.list(undefined, { dir }).length, 3);
		assert.equal(SessionStore.list(join(root, "missing"), { dir }).length, 0);
		assert.equal(SessionStore.latest(cwd, { dir })?.id, SessionStore.list(cwd, { dir })[0]!.id);
	});

	it("never reports an update before creation when mtime is older", () => {
		const root = tempRoot();
		const dir = join(root, "sessions");
		const cwd = join(root, "project");
		const store = SessionStore.create(cwd, { dir, id: "clock" });
		store.appendMessage(user("hi"));

		// Some filesystems round mtime down; recorded creation time keeps its
		// milliseconds, so the file can look older than the session it holds.
		const past = new Date(Date.now() - 60_000);
		utimesSync(store.path, past, past);

		const info = SessionStore.list(cwd, { dir }).find((candidate) => candidate.id === "clock")!;
		assert.ok(info.updatedAt >= info.createdAt);
	});

	it("records model and mode changes as entries but not transcript messages", () => {
		const { store } = setup();
		store.appendMessage(user("hi"));
		store.setModel("mock:one");
		store.setMode("plan");

		assert.deepEqual(store.load().map((entry) => entry.type), ["meta", "message", "model", "mode"]);
		assert.deepEqual(transcript(store.messages()), ["user:hi"]);
	});
});
