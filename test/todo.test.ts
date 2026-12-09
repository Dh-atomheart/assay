/**
 * Tool-local tests for TodoWrite and Skill.
 *
 * Both tools persist or read files owned by the session, so every test works
 * in a fresh temp directory and never touches the repository.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { JsonObject, SkillInfo, TextBlock, Tool, ToolContext, ToolResult } from "../src/core/types.ts";
import { skillTool } from "../src/tools/skill.ts";
import { TodoStore, todoTool } from "../src/tools/todo.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `assay-${prefix}-`));
	tempDirs.push(dir);
	return dir;
}

function makeContext(cwd: string, overrides: Partial<ToolContext> = {}): ToolContext {
	const abort = new AbortController();
	const base: ToolContext = {
		cwd,
		signal: abort.signal,
		sessionId: "session-1",
		turn: 1,
		permissions: { mode: "default", check: async () => ({ behavior: "allow" }) },
		hooks: { has: () => false, run: async () => ({}) },
		files: { markRead: () => {}, get: () => undefined, isStale: async () => false },
		abort,
		env: { platform: process.platform, shell: "bash", isGitRepo: false },
	};
	return { ...base, ...overrides };
}

function resultText(result: ToolResult): string {
	return result.content
		.filter((block): block is TextBlock => block.type === "text")
		.map((block) => block.text)
		.join("");
}

/** See the equivalent helper in subagents.test.ts: assert a plain result. */
async function executeTool(tool: Tool, args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
	const result = tool.execute(args, ctx);
	if (Symbol.asyncIterator in result) {
		throw new Error(`Expected ${tool.name} to return a ToolResult, got an async generator.`);
	}
	return result;
}

function todoFile(cwd: string, sessionId = "session-1"): string {
	return join(cwd, ".assay", "todos", `${sessionId}.json`);
}

const sampleTodos = [
	{ content: "Write the parser", status: "pending", activeForm: "Writing the parser" },
	{ content: "Wire the CLI", status: "in_progress", activeForm: "Wiring the CLI" },
	{ content: "Read the spec", status: "completed", activeForm: "Reading the spec" },
];

// ---------------------------------------------------------------------------
// TodoStore
// ---------------------------------------------------------------------------

test("TodoStore persists and reloads a list", () => {
	const dir = makeTempDir("todo-store");
	const store = new TodoStore("session-1", dir);
	const items = [
		{ id: "t1", content: "One", status: "pending" as const, activeForm: "Doing one" },
		{ id: "t2", content: "Two", status: "completed" as const, activeForm: "Doing two" },
	];

	store.write(items);

	assert.equal(store.filePath, join(dir, "session-1.json"));
	assert.deepEqual(store.list(), items);
	assert.deepEqual(TodoStore.load("session-1", dir), items);
	assert.deepEqual(new TodoStore("session-1", dir).list(), items);
});

test("TodoStore.clear removes the file and list returns empty afterwards", () => {
	const dir = makeTempDir("todo-clear");
	const store = new TodoStore("session-1", dir);
	store.write([{ id: "t1", content: "One", status: "pending", activeForm: "Doing one" }]);
	assert.equal(existsSync(store.filePath), true);

	store.clear();

	assert.equal(existsSync(store.filePath), false);
	assert.deepEqual(store.list(), []);
	// Clearing twice is a no-op, not an error.
	assert.doesNotThrow(() => store.clear());
});

test("TodoStore tolerates a corrupt file and sanitizes session ids", () => {
	const dir = makeTempDir("todo-corrupt");
	writeFileSync(join(dir, "broken.json"), "{ not json", "utf8");
	assert.deepEqual(TodoStore.load("broken", dir), []);

	const store = new TodoStore("a/b:c", dir);
	store.write([{ id: "t1", content: "One", status: "pending", activeForm: "Doing one" }]);
	assert.equal(existsSync(join(dir, "a_b_c.json")), true);
});

// ---------------------------------------------------------------------------
// TodoWrite
// ---------------------------------------------------------------------------

test("TodoWrite persists to <cwd>/.assay/todos and renders a compact list", async () => {
	const cwd = makeTempDir("todo-tool");
	const result = await executeTool(todoTool,{ todos: sampleTodos }, makeContext(cwd));

	assert.notEqual(result.isError, true);
	assert.equal(
		resultText(result),
		["[ ] 1. Write the parser", "[→] 2. Wire the CLI", "[✓] 3. Read the spec"].join("\n"),
	);

	const saved = JSON.parse(readFileSync(todoFile(cwd), "utf8")) as Array<Record<string, unknown>>;
	assert.equal(saved.length, 3);
	assert.equal(saved[0]?.id, "t1");
	assert.equal(saved[1]?.id, "t2");
	assert.equal(saved[2]?.id, "t3");
	assert.equal(saved[1]?.activeForm, "Wiring the CLI");

	const details = result.details as unknown as { todos?: Array<{ id?: string; status?: string }> };
	assert.equal(details.todos?.length, 3);
	assert.equal(details.todos?.[1]?.id, "t2");
	assert.equal(details.todos?.[1]?.status, "in_progress");
});

test("TodoWrite replaces the previous list and assigns stable positional ids", async () => {
	const cwd = makeTempDir("todo-replace");
	const ctx = makeContext(cwd);

	await executeTool(todoTool,{ todos: sampleTodos }, ctx);
	const second = await executeTool(todoTool,
		{
			todos: [
				{ content: "Write the parser", status: "completed", activeForm: "Writing the parser" },
				{ content: "Wire the CLI", status: "completed", activeForm: "Wiring the CLI" },
			],
		},
		ctx,
	);

	assert.equal(resultText(second), "[✓] 1. Write the parser\n[✓] 2. Wire the CLI");
	assert.deepEqual(TodoStore.load("session-1", join(cwd, ".assay", "todos")), [
		{ id: "t1", content: "Write the parser", status: "completed", activeForm: "Writing the parser" },
		{ id: "t2", content: "Wire the CLI", status: "completed", activeForm: "Wiring the CLI" },
	]);
});

test("TodoWrite rejects more than one in_progress item", async () => {
	const cwd = makeTempDir("todo-two-active");
	const todos = [
		{ content: "First", status: "in_progress", activeForm: "Doing first" },
		{ content: "Second", status: "in_progress", activeForm: "Doing second" },
	];

	const result = await executeTool(todoTool,{ todos }, makeContext(cwd));
	assert.equal(result.isError, true);
	assert.match(resultText(result), /at most one/i);
	assert.equal(existsSync(todoFile(cwd)), false);

	assert.throws(
		() => todoTool.validate?.({ todos } satisfies JsonObject, { cwd }),
		/at most one/i,
	);
});

test("TodoWrite rejects unknown statuses and missing fields", async () => {
	const cwd = makeTempDir("todo-invalid");
	const ctx = makeContext(cwd);

	const badStatus = await executeTool(todoTool,
		{ todos: [{ content: "Thing", status: "started", activeForm: "Doing thing" }] },
		ctx,
	);
	assert.equal(badStatus.isError, true);
	assert.match(resultText(badStatus), /Invalid status/);

	const missingActiveForm = await executeTool(todoTool,
		{ todos: [{ content: "Thing", status: "pending" }] },
		ctx,
	);
	assert.equal(missingActiveForm.isError, true);
	assert.match(resultText(missingActiveForm), /activeForm/);

	const emptyContent = await executeTool(todoTool,
		{ todos: [{ content: "   ", status: "pending", activeForm: "Doing thing" }] },
		ctx,
	);
	assert.equal(emptyContent.isError, true);
	assert.match(resultText(emptyContent), /content/);

	const notArray = await executeTool(todoTool,{ todos: "nope" }, ctx);
	assert.equal(notArray.isError, true);
	assert.match(resultText(notArray), /array/);
});

test("TodoWrite with an empty list clears the stored list", async () => {
	const cwd = makeTempDir("todo-empty");
	const ctx = makeContext(cwd);

	await executeTool(todoTool,{ todos: sampleTodos }, ctx);
	const result = await executeTool(todoTool,{ todos: [] }, ctx);

	assert.notEqual(result.isError, true);
	assert.match(resultText(result), /no todos/i);
	assert.deepEqual(JSON.parse(readFileSync(todoFile(cwd), "utf8")), []);
});

test("TodoWrite metadata is correct for the loop's scheduling", () => {
	assert.equal(todoTool.name, "TodoWrite");
	assert.equal(todoTool.readOnly, false);
	assert.equal(todoTool.concurrency, "exclusive");
});

// ---------------------------------------------------------------------------
// Skill
// ---------------------------------------------------------------------------

function writeSkill(cwd: string, name: string, body: string): SkillInfo {
	const dir = join(cwd, ".assay", "skills", name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	writeFileSync(
		path,
		["---", `name: ${name}`, "description: Test skill for the skill tool", "---", "", body].join("\n"),
		"utf8",
	);
	return { name, description: "Test skill for the skill tool", path, dir };
}

test("Skill loads the body, strips frontmatter, and labels the text", async () => {
	const cwd = makeTempDir("skill-happy");
	const skill = writeSkill(cwd, "demo", "# Demo\n\nDo the thing.\n\nThen verify it.");
	const result = await executeTool(skillTool,
		{ name: "demo" },
		makeContext(cwd, { skills: [skill] }),
	);

	assert.notEqual(result.isError, true);
	const text = resultText(result);
	assert.ok(text.startsWith("# Skill: demo"));
	assert.match(text, /not a new request from the user/i);
	assert.match(text, /Do the thing\./);
	assert.match(text, /Then verify it\./);
	assert.equal(text.includes("description: Test skill"), false, "frontmatter must be stripped");

	const details = result.details as unknown as { name?: string; path?: string; truncated?: boolean };
	assert.equal(details.name, "demo");
	assert.equal(details.path, skill.path);
	assert.equal(details.truncated, false);
});

test("Skill looks names up case-insensitively after an exact miss", async () => {
	const cwd = makeTempDir("skill-case");
	const skill = writeSkill(cwd, "demo", "body");
	const result = await executeTool(skillTool,{ name: "DEMO" }, makeContext(cwd, { skills: [skill] }));
	assert.notEqual(result.isError, true);
	assert.ok(resultText(result).startsWith("# Skill: demo"));
});

test("Skill lists available names when the skill is missing", async () => {
	const cwd = makeTempDir("skill-missing");
	const skill = writeSkill(cwd, "demo", "body");
	const result = await executeTool(skillTool,
		{ name: "other" },
		makeContext(cwd, { skills: [skill] }),
	);

	assert.equal(result.isError, true);
	assert.match(resultText(result), /Skill "other" was not found/);
	assert.match(resultText(result), /demo/);
});

test("Skill errors when no skills were discovered", async () => {
	const cwd = makeTempDir("skill-none");
	const result = await executeTool(skillTool,{ name: "demo" }, makeContext(cwd));
	assert.equal(result.isError, true);
	assert.match(resultText(result), /No skills are available/);
	assert.match(resultText(result), /\(none\)/);
});

test("Skill reports an unreadable skill file", async () => {
	const cwd = makeTempDir("skill-unreadable");
	const missing: SkillInfo = {
		name: "ghost",
		description: "Missing on disk",
		path: join(cwd, "does-not-exist", "SKILL.md"),
		dir: join(cwd, "does-not-exist"),
	};
	const result = await executeTool(skillTool,{ name: "ghost" }, makeContext(cwd, { skills: [missing] }));
	assert.equal(result.isError, true);
	assert.match(resultText(result), /Failed to read skill "ghost"/);
});

test("Skill caps oversized instructions and flags the truncation", async () => {
	const cwd = makeTempDir("skill-truncate");
	const skill = writeSkill(cwd, "big", "y".repeat(45_000));
	const result = await executeTool(skillTool,{ name: "big" }, makeContext(cwd, { skills: [skill] }));

	const text = resultText(result);
	assert.match(text, /truncated/i);
	assert.ok(text.length < 41_000, `expected a capped skill body, got ${text.length} chars`);
	const details = result.details as unknown as { truncated?: boolean };
	assert.equal(details.truncated, true);
});

test("Skill metadata is read-only and parallel-safe", () => {
	assert.equal(skillTool.name, "Skill");
	assert.equal(skillTool.readOnly, true);
	assert.equal(skillTool.concurrency, "parallel");
	assert.throws(() => skillTool.validate?.({ name: "  " }, { cwd: process.cwd() }), /name/);
});
