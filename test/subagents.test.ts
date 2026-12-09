import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { JsonObject, SubagentRequest, SubagentResult, TextBlock, Tool, ToolContext, ToolResult } from "../src/core/types.ts";
import {
	BUILTIN_AGENTS,
	loadAgentDefinitions,
	loadAgentDefinitionsWithWarnings,
	parseAgentDefinition,
} from "../src/subagents/definitions.ts";
import { buildSubagentPrompt } from "../src/subagents/prompt.ts";
import { taskTool } from "../src/tools/agent.ts";

// Point user-level agent discovery at a temp home so the developer's real
// ~/.assay/agents cannot change test outcomes.
const fakeHome = mkdtempSync(join(tmpdir(), "assay-home-"));
process.env.ASSAY_HOME = fakeHome;

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	rmSync(fakeHome, { recursive: true, force: true });
});

function makeProject(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `assay-${prefix}-`));
	tempDirs.push(dir);
	return dir;
}

function writeAgentFile(agentsDir: string, filename: string, content: string): void {
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, filename), content, "utf8");
}

function writeProjectAgent(cwd: string, filename: string, content: string): void {
	writeAgentFile(join(cwd, ".assay", "agents"), filename, content);
}

function makeContext(cwd: string, overrides: Partial<ToolContext> = {}): ToolContext {
	const abort = new AbortController();
	const base: ToolContext = {
		cwd,
		signal: abort.signal,
		sessionId: "test-session",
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

/**
 * Tool.execute can return an async generator for streaming progress. These
 * tools return plain results; this helper asserts that and gives the tests a
 * `ToolResult` instead of the union.
 */
async function executeTool(tool: Tool, args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
	const result = tool.execute(args, ctx);
	if (Symbol.asyncIterator in result) {
		throw new Error(`Expected ${tool.name} to return a ToolResult, got an async generator.`);
	}
	return result;
}

// ---------------------------------------------------------------------------
// Definition parsing
// ---------------------------------------------------------------------------

test("parses frontmatter, quoted values, comma tools, and body", () => {
	const parsed = parseAgentDefinition(
		[
			"---",
			'name: "reviewer"',
			"description: 'Reviews changes carefully'",
			"tools: Read, Grep , Glob",
			"model: anthropic:claude-sonnet-4-5",
			"---",
			"",
			"# Reviewer",
			"",
			"Review the diff.",
		].join("\n"),
		"memory",
	);

	assert.ok(parsed.definition);
	assert.equal(parsed.definition.name, "reviewer");
	assert.equal(parsed.definition.description, "Reviews changes carefully");
	assert.deepEqual(parsed.definition.tools, ["Read", "Grep", "Glob"]);
	assert.equal(parsed.definition.model, "anthropic:claude-sonnet-4-5");
	assert.equal(parsed.definition.body, "# Reviewer\n\nReview the diff.");
	assert.equal(parsed.definition.source, "memory");
});

test("tools: * and bracketed lists parse", () => {
	const wildcard = parseAgentDefinition("---\nname: wild\ntools: *\n---\nbody", "memory");
	assert.deepEqual(wildcard.definition?.tools, "*");

	const bracketed = parseAgentDefinition("---\nname: bracketed\ntools: [Read, Grep]\n---\nbody", "memory");
	assert.deepEqual(bracketed.definition?.tools, ["Read", "Grep"]);

	// A missing tools field means "all tools", never "none".
	const missing = parseAgentDefinition("---\nname: missing-tools\n---\nbody", "memory");
	assert.deepEqual(missing.definition?.tools, "*");
});

test("missing name is skipped with a warning", () => {
	const parsed = parseAgentDefinition("---\ndescription: anonymous\n---\nbody", "memory");
	assert.equal(parsed.definition, undefined);
	assert.match(parsed.warning ?? "", /name/i);
});

test("missing description is derived from the first body line", () => {
	const parsed = parseAgentDefinition(
		"---\nname: nodesc\ntools: Read\n---\n# A short heading\nMore detail.",
		"memory",
	);
	assert.equal(parsed.definition?.description, "A short heading");
});

test("a file with no closing fence is rejected rather than half-parsed", () => {
	// Without a closing --- the whole file is body, so there is no name.
	const parsed = parseAgentDefinition("---\nname: unclosed\nbody without a fence", "memory");
	assert.equal(parsed.definition, undefined);
	assert.match(parsed.warning ?? "", /name/i);
});

test("loads project and user agents, with the project winning name conflicts", () => {
	writeAgentFile(
		join(fakeHome, ".assay", "agents"),
		"shared.md",
		"---\nname: shared-agent\ndescription: from user\ntools: Read\n---\nuser body",
	);
	const project = makeProject("precedence");
	writeProjectAgent(
		project,
		"shared.md",
		"---\nname: shared-agent\ndescription: from project\ntools: Grep\n---\nproject body",
	);

	const definitions = loadAgentDefinitions(project);
	const shared = definitions.find((definition) => definition.name === "shared-agent");
	assert.ok(shared);
	assert.equal(shared.description, "from project");
	assert.deepEqual(shared.tools, ["Grep"]);
	assert.equal(shared.body, "project body");
});

test("invalid files are reported with warnings and non-markdown files ignored", () => {
	const project = makeProject("warnings");
	writeProjectAgent(project, "broken.md", "---\ndescription: no name\n---\nbody");
	writeProjectAgent(project, "ignored.txt", "---\nname: ignored\n---\nbody");

	const { agents, warnings } = loadAgentDefinitionsWithWarnings(project);
	assert.equal(agents.some((definition) => definition.name === "ignored"), false);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0]?.file.endsWith("broken.md"));
	assert.match(warnings[0]?.message ?? "", /name/i);
});

test("built-in agents exist with the expected tool sets", () => {
	const project = makeProject("builtins");
	const definitions = loadAgentDefinitions(project);

	const general = definitions.find((definition) => definition.name === "general-purpose");
	const explore = definitions.find((definition) => definition.name === "explore");
	const plan = definitions.find((definition) => definition.name === "plan");

	assert.ok(general);
	assert.equal(general.tools, "*");
	assert.equal(general.source, "built-in");

	assert.ok(explore);
	assert.ok(Array.isArray(explore.tools));
	assert.ok(explore.tools.includes("Read"));
	assert.equal(explore.tools.includes("Edit"), false);
	assert.equal(explore.tools.includes("Write"), false);
	assert.equal(explore.tools.includes("Bash"), false);

	assert.ok(plan);
	assert.ok(Array.isArray(plan.tools));
	assert.equal(plan.tools.includes("Edit"), false);

	assert.equal(BUILTIN_AGENTS.length, 3);
});

// ---------------------------------------------------------------------------
// Prompt composition
// ---------------------------------------------------------------------------

test("subagent prompt states isolation, scope, and the allowed tools", () => {
	const project = makeProject("prompt");
	const explore = BUILTIN_AGENTS.find((definition) => definition.name === "explore");
	assert.ok(explore);

	const prompt = buildSubagentPrompt(explore, "Find every call to parseConfig.", project);
	assert.match(prompt, /Find every call to parseConfig\./);
	assert.match(prompt, /no access to the parent conversation/i);
	assert.match(prompt, /do not ask the user questions/i);
	assert.match(prompt, /path\/to\/file\.ts:42/);
	assert.match(prompt, /Read, Glob, Grep, LS/);
	assert.match(prompt, /read-only/i);
	assert.ok(prompt.includes(project));
});

// ---------------------------------------------------------------------------
// Task tool
// ---------------------------------------------------------------------------

test("Task is exclusive, not read-only, and needs no permission of its own", () => {
	assert.equal(taskTool.name, "Task");
	assert.equal(taskTool.readOnly, false);
	assert.equal(taskTool.concurrency, "exclusive");
	assert.equal(taskTool.requiresPermission, false);
});

test("Task reports an error when the runtime has no subagent runner", async () => {
	const project = makeProject("task-unavailable");
	const result = await executeTool(taskTool,
		{ description: "Explore", prompt: "Find the parser." },
		makeContext(project),
	);

	assert.equal(result.isError, true);
	assert.match(resultText(result), /unavailable/i);
});

test("Task runs the named agent with its allowed tools and task in the prompt", async () => {
	const project = makeProject("task-explore");
	let captured: SubagentRequest | undefined;
	const fakeSpawn = async (request: SubagentRequest): Promise<SubagentResult> => {
		captured = request;
		return {
			output: "src/core/loop.ts:100 calls it.",
			usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0 },
			turns: 4,
		};
	};

	const result = await executeTool(taskTool,
		{
			description: "Find parseConfig callers",
			prompt: "Find every call to parseConfig and report path:line.",
			subagent_type: "explore",
		},
		makeContext(project, { spawnAgent: fakeSpawn }),
	);

	assert.ok(captured);
	assert.equal(captured.agentType, "explore");
	assert.deepEqual(captured.allowedTools, ["Read", "Glob", "Grep", "LS"]);
	// The task reaches the runtime verbatim; the runtime composes the child's
	// system prompt from it (see buildSubagentPrompt, tested above).
	assert.equal(captured.prompt, "Find every call to parseConfig and report path:line.");

	const text = resultText(result);
	assert.match(text, /^<subagent-report agent="explore" turns="4">/);
	assert.match(text, /src\/core\/loop\.ts:100 calls it\./);
	assert.match(text, /<\/subagent-report>$/);

	const details = result.details as unknown as {
		agent?: string;
		turns?: number;
		truncated?: boolean;
		usage?: { input?: number; output?: number };
	};
	assert.equal(details.agent, "explore");
	assert.equal(details.turns, 4);
	assert.equal(details.truncated, false);
	assert.equal(details.usage?.input, 120);
	assert.deepEqual(result.usage, { input: 120, output: 30, cacheRead: 0, cacheWrite: 0 });
});

test("Task defaults to general-purpose and honors explicit model overrides", async () => {
	const project = makeProject("task-default");
	let captured: SubagentRequest | undefined;
	const fakeSpawn = async (request: SubagentRequest): Promise<SubagentResult> => {
		captured = request;
		return {
			output: "done",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			turns: 1,
		};
	};

	await executeTool(taskTool,
		{ description: "Do work", prompt: "Do the thing.", model: "anthropic:claude-opus-4-5" },
		makeContext(project, { spawnAgent: fakeSpawn }),
	);

	assert.ok(captured);
	assert.equal(captured.agentType, "general-purpose");
	assert.equal(captured.allowedTools, undefined);
	assert.equal(captured.model, "anthropic:claude-opus-4-5");
});

test("Task uses a project-defined agent, its tools, and its default model", async () => {
	const project = makeProject("task-custom");
	writeProjectAgent(
		project,
		"reviewer.md",
		[
			"---",
			"name: reviewer",
			"description: Reviews a diff",
			"tools: Read, Grep",
			"model: anthropic:claude-sonnet-4-5",
			"---",
			"Review carefully and cite lines.",
		].join("\n"),
	);

	let captured: SubagentRequest | undefined;
	const fakeSpawn = async (request: SubagentRequest): Promise<SubagentResult> => {
		captured = request;
		return {
			output: "No issues.",
			usage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 },
			turns: 2,
		};
	};

	await executeTool(taskTool,
		{ description: "Review diff", prompt: "Review HEAD against main.", subagent_type: "reviewer" },
		makeContext(project, { spawnAgent: fakeSpawn }),
	);

	assert.ok(captured);
	assert.equal(captured.agentType, "reviewer");
	assert.deepEqual(captured.allowedTools, ["Read", "Grep"]);
	assert.equal(captured.model, "anthropic:claude-sonnet-4-5");
	assert.equal(captured.prompt, "Review HEAD against main.");
	// The definition body belongs to the composed system prompt, not the task.
	assert.equal(captured.prompt.includes("Review carefully"), false);
});

test("Task rejects an unknown agent type and lists what is available", async () => {
	const project = makeProject("task-unknown");
	const result = await executeTool(taskTool,
		{ description: "Nope", prompt: "Do something.", subagent_type: "nonexistent" },
		makeContext(project, {
			spawnAgent: async () => ({
				output: "should not run",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				turns: 0,
			}),
		}),
	);

	assert.equal(result.isError, true);
	assert.match(resultText(result), /Unknown subagent type "nonexistent"/);
	assert.match(resultText(result), /general-purpose/);
});

test("Task truncates oversized reports and flags the truncation", async () => {
	const project = makeProject("task-truncate");
	const result = await executeTool(taskTool,
		{ description: "Huge report", prompt: "Generate a lot of text." },
		makeContext(project, {
			spawnAgent: async () => ({
				output: "x".repeat(31_000),
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
				turns: 2,
			}),
		}),
	);

	const text = resultText(result);
	assert.match(text, /truncated/i);
	assert.ok(text.length < 31_000, `expected a capped report, got ${text.length} chars`);
	assert.match(text, /<\/subagent-report>$/);

	const details = result.details as unknown as { truncated?: boolean };
	assert.equal(details.truncated, true);
});

test("Task turns a thrown spawn failure into an error result", async () => {
	const project = makeProject("task-throw");
	const result = await executeTool(taskTool,
		{ description: "Fails", prompt: "Do the thing." },
		makeContext(project, {
			spawnAgent: async () => {
				throw new Error("provider exploded");
			},
		}),
	);

	assert.equal(result.isError, true);
	assert.match(resultText(result), /provider exploded/);
});

test("Task validation requires a usable description and prompt", () => {
	const cwd = makeProject("task-validate");
	assert.throws(() => taskTool.validate?.({ description: "", prompt: "x" }, { cwd }), /description/);
	assert.throws(() => taskTool.validate?.({ description: "ok", prompt: "   " }, { cwd }), /prompt/);
	assert.doesNotThrow(() => taskTool.validate?.({ description: "ok", prompt: "x" }, { cwd }));
});
