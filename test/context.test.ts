import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { estimateTokens } from "../src/core/compaction.ts";
import { buildSystemPrompt, discoverContextFiles, environmentBlock, formatSkillsForPrompt } from "../src/core/context.ts";
import type { ModelSpec, SkillInfo, ToolRuntime } from "../src/core/types.ts";
import { appendToMemory, ensureMemoryFile, loadProjectMemory } from "../src/memory/index.ts";
import { recordNote } from "../src/memory/session.ts";

const roots: string[] = [];
const homeRoot = mkdtempSync(join(tmpdir(), "assay-home-"));
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
process.env.HOME = homeRoot;
process.env.USERPROFILE = homeRoot;

const model: ModelSpec = { id: "mock-model", provider: "mock", contextWindow: 200_000, maxOutput: 8_192 };

const readTool: ToolRuntime = {
	tool: {
		name: "Read",
		label: "Read",
		description: "Read a file from disk.",
		parameters: { type: "object" },
		readOnly: true,
		snippet: "Read a file from disk (path, offset, limit).",
		guidelines: ["Read a file before editing it.", "Use offset and limit for large files."],
		execute: async () => ({ content: [] }),
	},
	declaration: { name: "Read", description: "Read a file from disk.", parameters: { type: "object" } },
};

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "assay-context-"));
	roots.push(root);
	return root;
}

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf8");
}

function read(path: string): string {
	return readFileSync(path, "utf8");
}

function skill(name: string, description: string, dir: string): SkillInfo {
	return { name, description, path: join(dir, "SKILL.md"), dir };
}

after(() => {
	process.env.HOME = originalHome;
	process.env.USERPROFILE = originalUserProfile;
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	rmSync(homeRoot, { recursive: true, force: true });
});

describe("buildSystemPrompt", () => {
	it("orders sections and renders tools, project, memory, and skills", () => {
		const cwd = tempRoot();
		write(join(cwd, "ASSAY.md"), "Project rule: prefer small commits.");

		const prompt = buildSystemPrompt({
			cwd,
			model,
			tools: [readTool],
			memory: "User memory line.",
			skills: [skill("deploy", "Deploy the app", cwd)],
			extra: { custom: "Custom section body." },
			mode: "plan",
			appVersion: "0.1.0",
		});

		assert.deepEqual(Object.keys(prompt.sections), [
			"preamble",
			"rules",
			"environment",
			"tools",
			"project",
			"memory",
			"skills",
			"custom",
		]);

		assert.ok(prompt.sections.preamble!.startsWith("You are assay, a coding agent working in a terminal."));
		assert.ok(!prompt.sections.preamble!.includes("<preamble>"));

		const rules = prompt.sections.rules!;
		assert.ok(rules.startsWith("<rules>"));
		assert.ok(rules.includes("Read a file before you edit it"));
		assert.ok(rules.includes("Do not commit, push, or open a pull request unless the user asks."));
		const bullets = rules.split("\n").filter((line) => line.startsWith("- "));
		assert.ok(bullets.length >= 8 && bullets.length <= 14, `expected 8-14 rules, got ${bullets.length}`);

		assert.ok(prompt.sections.environment!.includes(`Working directory: ${resolve(cwd)}`));
		assert.ok(prompt.sections.environment!.includes("Model: mock/mock-model"));
		assert.ok(prompt.sections.environment!.includes("Permission mode: plan"));
		assert.ok(prompt.sections.environment!.includes("Assay: v0.1.0"));

		assert.ok(prompt.sections.tools!.includes("- Read: Read a file from disk (path, offset, limit)."));
		assert.ok(prompt.sections.tools!.includes("  - Read a file before editing it."));

		assert.ok(prompt.sections.project!.includes("Project rule: prefer small commits."));
		assert.ok(prompt.sections.project!.includes(`<context-file path="${resolve(cwd, "ASSAY.md")}">`));
		assert.equal(prompt.sections.memory, "<memory>\nUser memory line.\n</memory>");
		assert.ok(prompt.sections.skills!.includes("- deploy: Deploy the app"));
		assert.equal(prompt.sections.custom, "<custom>\nCustom section body.\n</custom>");
	});

	it("omits optional sections when there is nothing to add", () => {
		const cwd = tempRoot();
		const prompt = buildSystemPrompt({ cwd, model, tools: [] });
		assert.deepEqual(Object.keys(prompt.sections), ["preamble", "rules", "environment", "tools"]);
		assert.ok(prompt.sections.tools!.includes("No tools are available"));
	});

	it("does not repeat a context file that the caller supplied as memory", () => {
		const cwd = tempRoot();
		write(join(cwd, "ASSAY.md"), "Shared instruction.");
		const memory = loadProjectMemory(cwd).text;

		const prompt = buildSystemPrompt({ cwd, model, tools: [], memory });
		assert.equal(prompt.sections.project, undefined);
		assert.ok(prompt.sections.memory!.includes("Shared instruction."));
		assert.equal(prompt.sections.memory!.match(/Shared instruction\./g)?.length, 1);
	});

	it("tolerates a missing workspace and ignores reserved extra keys", () => {
		const cwd = join(tempRoot(), "does", "not", "exist");
		const prompt = buildSystemPrompt({
			cwd,
			model,
			tools: [readTool],
			extra: { preamble: "overwritten?", "not a tag": "ignored", "" : "ignored" },
		});
		assert.ok(prompt.sections.preamble!.startsWith("You are assay"));
		assert.ok(!("not a tag" in prompt.sections));
		assert.equal(prompt.sections.project, undefined);
	});
});

describe("context file discovery", () => {
	it("reads root-first and uses AGENTS.md only where ASSAY.md is absent", () => {
		const root = tempRoot();
		write(join(root, "ASSAY.md"), "root instructions");
		write(join(root, "mid", "AGENTS.md"), "mid instructions");
		write(join(root, "mid", "sub", "ASSAY.md"), "sub instructions");
		write(join(root, "mid", "sub", "deep", "ASSAY.md"), "deep instructions");
		const cwd = join(root, "mid", "sub", "deep");

		const files = discoverContextFiles(cwd)
			.map((file) => file.path)
			.filter((path) => path.startsWith(root));

		assert.deepEqual(files, [
			join(root, "ASSAY.md"),
			join(root, "mid", "AGENTS.md"),
			join(root, "mid", "sub", "ASSAY.md"),
			join(root, "mid", "sub", "deep", "ASSAY.md"),
		]);
	});

	it("honours custom names and skips user memory for them", () => {
		const root = tempRoot();
		write(join(homedir(), ".assay", "ASSAY.md"), "global memory");
		write(join(root, "NOTES.md"), "root notes");
		write(join(root, "AGENTS.md"), "agents at root");
		write(join(root, "sub", "NOTES.md"), "sub notes");
		const cwd = join(root, "sub");

		const files = discoverContextFiles(cwd, ["NOTES.md"]).map((file) => file.path);
		const globalMemory = join(homedir(), ".assay", "ASSAY.md");
		assert.ok(!files.includes(globalMemory));
		assert.deepEqual(
			files.filter((path) => path.startsWith(root)),
			[join(root, "NOTES.md"), join(root, "sub", "NOTES.md")],
		);

		rmSync(join(homedir(), ".assay"), { recursive: true, force: true });
	});

	it("puts user memory before project files", () => {
		const root = tempRoot();
		const userMemory = join(homedir(), ".assay", "ASSAY.md");
		write(userMemory, "global memory");
		write(join(root, "ASSAY.md"), "project memory");

		const files = discoverContextFiles(root).map((file) => file.path);
		assert.equal(files[0], userMemory);
		assert.equal(files[1], join(root, "ASSAY.md"));

		rmSync(join(homedir(), ".assay"), { recursive: true, force: true });
	});

	it("returns nothing for an empty workspace and tolerates unreadable candidates", () => {
		const root = tempRoot();
		const files = discoverContextFiles(root).filter((file) => file.path.startsWith(root));
		assert.deepEqual(files, []);
	});
});

describe("truncation", () => {
	it("caps each context file and the total project section", () => {
		const root = tempRoot();
		const sentinel = "TAIL-SENTINEL-SHOULD-NOT-APPEAR";
		const body = `${"x".repeat(9_000)}${sentinel}`;
		write(join(root, "ASSAY.md"), body);
		write(join(root, "a", "ASSAY.md"), body);
		write(join(root, "a", "b", "ASSAY.md"), body);
		write(join(root, "a", "b", "c", "ASSAY.md"), body);
		const cwd = join(root, "a", "b", "c");

		const prompt = buildSystemPrompt({ cwd, model, tools: [] });
		const project = prompt.sections.project!;
		assert.ok(project.includes("…truncated"));
		assert.ok(!project.includes(sentinel));
		assert.ok(project.includes("Context files were truncated at 24000 characters."));
	});

	it("keeps the prompt compact for a normal project", () => {
		const cwd = tempRoot();
		write(join(cwd, "ASSAY.md"), "A short instruction.");
		const prompt = buildSystemPrompt({ cwd, model, tools: [readTool] });
		assert.ok(estimateTokens([prompt]) < 4_000);
	});
});

describe("environment and skills formatting", () => {
	it("describes the platform, date, node, and git state", () => {
		const cwd = tempRoot();
		const block = environmentBlock(cwd);
		assert.ok(block.includes(`Working directory: ${resolve(cwd)}`));
		assert.ok(block.includes(`Platform: ${process.platform}`));
		assert.ok(block.includes(`Node: ${process.version}`));
		assert.match(block, /Date: \d{4}-\d{2}-\d{2}/);
		assert.match(block, /^Git: (not a repository|branch )/m);
	});

	it("formats skills as name and description only", () => {
		assert.equal(formatSkillsForPrompt([]), "");
		const text = formatSkillsForPrompt([skill("deploy", "Ship the app", "/skills/deploy")]);
		assert.ok(text.includes("- deploy: Ship the app"));
		assert.ok(!text.includes("/skills/deploy"));
	});
});

describe("project memory", () => {
	it("creates a starter file once and appends notes", () => {
		const cwd = tempRoot();
		const path = ensureMemoryFile(cwd);
		assert.equal(path, join(resolve(cwd), ".assay", "ASSAY.md"));
		assert.ok(existsSync(path));
		assert.ok(read(path).includes("# Project memory"));

		const before = read(path);
		ensureMemoryFile(cwd);
		assert.equal(read(path), before);

		appendToMemory(cwd, "Run tests with node --test.");
		appendToMemory(cwd, "   ");
		const after = read(path);
		assert.equal(after.match(/Run tests with node --test\./g)?.length, 1);
		assert.ok(after.startsWith(before));
	});

	it("loads discovered memory as text and reports the files", () => {
		const cwd = tempRoot();
		write(join(cwd, "ASSAY.md"), "Memory from disk.");
		const memory = loadProjectMemory(cwd);
		assert.deepEqual(memory.files, [join(resolve(cwd), "ASSAY.md")]);
		assert.ok(memory.text.includes("Memory from disk."));
		assert.ok(memory.text.includes(join(resolve(cwd), "ASSAY.md")));
	});

	it("writes session notes under .assay/notes with a safe file name", () => {
		const cwd = tempRoot();
		const previous = process.cwd();
		try {
			process.chdir(cwd);
			recordNote("sess/one", "first note");
			recordNote("sess/one", "second note");
			const notes = readFileSync(join(cwd, ".assay", "notes", "sess_one.md"), "utf8");
			assert.ok(notes.includes("# Session notes: sess/one"));
			assert.ok(notes.includes("first note"));
			assert.ok(notes.includes("second note"));
		} finally {
			process.chdir(previous);
		}
	});
});
