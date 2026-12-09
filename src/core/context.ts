/**
 * System prompt assembly.
 *
 * The prompt is a small, ordered set of named sections. Order is the contract:
 * identity first, then behaviour, then the environment the model is acting in,
 * then tools, project instructions, memory, and skills. Anything the caller
 * adds lands after those.
 *
 * Context files are found by walking from the working directory to the
 * filesystem root. The deepest directory is read last, so the nearest
 * instructions appear closest to the conversation. Files are capped so one
 * giant ASSAY.md cannot crowd out the transcript.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ModelSpec, PermissionMode, SkillInfo, SystemMessage, ToolRuntime } from "./types.ts";

export interface BuildPromptOptions {
	cwd: string;
	model: ModelSpec;
	tools: ToolRuntime[];
	skills?: SkillInfo[];
	mode?: PermissionMode;
	memory?: string;
	extra?: Record<string, string>;
	appVersion?: string;
}

const DEFAULT_CONTEXT_FILES = ["ASSAY.md", ".assay/ASSAY.md", "AGENTS.md"];
const USER_MEMORY_FILE = join(".assay", "ASSAY.md");
const MAX_FILE_CHARS = 8_000;
const MAX_CONTEXT_CHARS = 24_000;
const TRUNCATION_MARKER = "\n…truncated";

const RESERVED_SECTIONS = new Set(["preamble", "rules", "environment", "tools", "project", "memory", "skills"]);

const PREAMBLE = `You are assay, a coding agent working in a terminal.

You help with real code in a real workspace: reading it, changing it, running it, and explaining what happened. Work from evidence in the repository, not from assumption.

Tone: direct and plain. No filler, no flattery, no cheerleading. Prefer action over narration — do the work, then say briefly what changed. Admit uncertainty instead of bluffing. Never invent file contents, command output, or API behaviour. If something failed or was skipped, say so plainly.

How to work: look before you change (read the file, search for the call sites, run the command), then make the smallest change that solves it, then verify it. For anything with more than a couple of steps, keep a todo list instead of narrating your intentions. When you finish, state what changed and what you checked, then stop.`;

const RULES = [
	"Read a file before you edit it; base edits on its current contents, never on memory.",
	"Use the dedicated tool for the job — Read, Glob, Grep, Edit, Write — before reaching for Bash.",
	"Do not create files unless they are needed to finish the task.",
	"Keep changes minimal and in scope; do not refactor unrelated code.",
	"Do not commit, push, or open a pull request unless the user asks.",
	"Verify changes with the project's tests, typecheck, or a direct run when one exists.",
	"Report results honestly: say what passed, what failed, and what you did not run.",
	"Do not use emojis unless the user asks for them.",
	"Prefer concrete, checkable statements over summaries of your own intent.",
	"If a tool call fails, diagnose the failure instead of repeating the same call.",
	"After using tools, always end with one or two sentences: what changed and what you verified. Never stop silently.",
	"For work with more than two steps, call TodoWrite first and mark each item completed as you finish it.",
	"Leave the workspace in a state the user can inspect: no stray files, no half-applied edits.",
];

/**
 * Build the ordered system message for a run. Optional sections are omitted
 * when empty; `extra` sections are appended after skills in insertion order.
 */
export function buildSystemPrompt(opts: BuildPromptOptions): SystemMessage {
	const sections: Record<string, string> = {};

	sections.preamble = PREAMBLE;
	sections.rules = RULES.map((rule) => `- ${rule}`).join("\n");
	sections.environment = environmentSection(opts.cwd, opts.model, opts.mode, opts.appVersion);
	sections.tools = formatToolsForPrompt(opts.tools);

	const memory = opts.memory?.trim();
	const contextFiles = discoverContextFiles(opts.cwd);
	// A caller that already loaded a context file into `memory` must not have
	// it repeated in the project section.
	const project = formatProjectFiles(contextFiles, memory);
	if (project) sections.project = project;
	if (memory) sections.memory = memory;

	if (opts.skills && opts.skills.length > 0) {
		const skills = formatSkillsForPrompt(opts.skills).trim();
		if (skills) sections.skills = skills;
	}

	for (const [name, content] of Object.entries(opts.extra ?? {})) {
		if (!content.trim() || RESERVED_SECTIONS.has(name)) continue;
		if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) continue;
		sections[name] = content.trim();
	}

	const message: SystemMessage = { role: "system", sections: {} };
	message.sections.preamble = sections.preamble!;
	for (const [name, content] of Object.entries(sections)) {
		if (name === "preamble") continue;
		message.sections[name] = `<${name}>\n${content}\n</${name}>`;
	}
	return message;
}

/**
 * Find context files from `cwd` up to the filesystem root, root-first.
 * `AGENTS.md` is used only in a directory that has no ASSAY.md, so a project
 * that has migrated is not read twice. The user-level `~/.assay/ASSAY.md`
 * comes first, before any project file.
 */
export function discoverContextFiles(cwd: string, names?: string[]): Array<{ path: string; content: string }> {
	const custom = names?.map((name) => name.trim()).filter((name) => name.length > 0);
	const candidates = custom && custom.length > 0 ? custom : DEFAULT_CONTEXT_FILES;
	const useAgentsFallback = custom === undefined || custom.length === 0;

	const directories: string[] = [];
	let directory = resolve(cwd);
	while (true) {
		directories.push(directory);
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	directories.reverse();

	const seen = new Set<string>();
	const files: Array<{ path: string; content: string }> = [];

	const add = (filePath: string): void => {
		const key = normalizeKey(filePath);
		if (seen.has(key)) return;
		seen.add(key);
		const content = readTextFile(filePath);
		if (content === undefined) return;
		files.push({ path: filePath, content });
	};

	if (useAgentsFallback) {
		const userMemory = join(homedir(), USER_MEMORY_FILE);
		if (existsSync(userMemory)) add(userMemory);
	}

	for (const dir of directories) {
		const found: string[] = [];
		for (const name of candidates) {
			if (isAbsolute(name) || name.split(/[\\/]/).includes("..")) continue;
			const filePath = join(dir, name);
			if (isFile(filePath)) found.push(filePath);
		}

		if (useAgentsFallback) {
			// AGENTS.md is a fallback, not an additional file: include it only
			// when this directory has no ASSAY.md of its own.
			const assayFiles = found.filter((filePath) => !filePath.endsWith("AGENTS.md"));
			for (const filePath of assayFiles.length > 0 ? assayFiles : found) add(filePath);
		} else {
			for (const filePath of found) add(filePath);
		}
	}

	return files;
}

/** One compact environment block: where we are, what VCS says, what machine, when. */
export function environmentBlock(cwd: string): string {
	const workingDirectory = resolve(cwd);
	const lines = [`Working directory: ${workingDirectory}`];

	const git = gitState(workingDirectory);
	lines.push(git ? `Git: branch ${git.branch}, ${git.state}` : "Git: not a repository");

	lines.push(`Platform: ${process.platform} (${process.arch})`);
	lines.push(`Node: ${process.version}`);
	lines.push(`Date: ${new Date().toISOString().slice(0, 10)}`);
	return lines.join("\n");
}

/** Name-and-description only; a skill body is loaded on demand by the Skill tool. */
export function formatSkillsForPrompt(skills: SkillInfo[]): string {
	if (skills.length === 0) return "";
	const lines = [
		"Skills available in this session. Only the descriptions are loaded; when a task matches one, load its full instructions with the Skill tool before acting on it.",
		"",
		...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
	];
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function environmentSection(cwd: string, model: ModelSpec, mode?: PermissionMode, appVersion?: string): string {
	const lines = [environmentBlock(cwd), `Model: ${model.provider}/${model.id}`];
	if (mode) lines.push(`Permission mode: ${mode}`);
	if (appVersion) lines.push(`Assay: v${appVersion.replace(/^v/, "")}`);
	return lines.join("\n");
}

function formatToolsForPrompt(tools: ToolRuntime[]): string {
	if (tools.length === 0) return "No tools are available in this run.";

	const lines: string[] = [];
	for (const runtime of tools) {
		const snippet = runtime.tool.snippet?.trim() || runtime.declaration.description.trim();
		lines.push(`- ${runtime.tool.name}: ${snippet}`);
		for (const guideline of runtime.tool.guidelines ?? []) {
			const trimmed = guideline.trim();
			if (trimmed) lines.push(`  - ${trimmed}`);
		}
	}
	return lines.join("\n");
}

function formatProjectFiles(files: Array<{ path: string; content: string }>, memory?: string): string {
	const supplied = memory?.trim();
	const relevant = supplied
		? files.filter((file) => !supplied.includes(file.content.trim()))
		: files;
	if (relevant.length === 0) return "";

	const blocks: string[] = ["Project instructions. Read the nearest file last; it overrides what came before."];
	let used = 0;

	for (const file of relevant) {
		const remaining = MAX_CONTEXT_CHARS - used;
		if (remaining <= 0) break;

		const limit = Math.min(MAX_FILE_CHARS, remaining);
		let content = file.content;
		if (content.length > limit) content = `${content.slice(0, limit).trimEnd()}${TRUNCATION_MARKER}`;
		used += content.length;

		blocks.push(`<context-file path="${escapeAttribute(file.path)}">\n${content}\n</context-file>`);
	}

	if (used >= MAX_CONTEXT_CHARS) {
		blocks.push(`(Context files were truncated at ${MAX_CONTEXT_CHARS} characters.)`);
	}
	return blocks.join("\n\n");
}

function gitState(cwd: string): { branch: string; state: string } | undefined {
	// stderr is discarded on purpose: "not a git repository" is an expected
	// answer here, not something the user should see during startup.
	const options = {
		cwd,
		encoding: "utf8" as const,
		timeout: 2_000,
		windowsHide: true,
		stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
	};
	try {
		const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], options).trim();
		const status = execFileSync("git", ["status", "--porcelain"], options).trim();
		const lines = status.length > 0 ? status.split(/\r?\n/).filter((line) => line.length > 0) : [];
		const untracked = lines.filter((line) => line.startsWith("??")).length;
		const changed = lines.length - untracked;
		const state = lines.length === 0 ? "clean" : `${changed} changed, ${untracked} untracked`;
		return { branch: branch === "HEAD" ? "HEAD (detached)" : branch, state };
	} catch {
		return undefined;
	}
}

function isFile(filePath: string): boolean {
	try {
		return existsSync(filePath) && statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function readTextFile(filePath: string): string | undefined {
	try {
		const content = readFileSync(filePath, "utf8").replace(/^﻿/, "");
		return content.trim().length > 0 ? content.trimEnd() : undefined;
	} catch {
		return undefined;
	}
}

function normalizeKey(filePath: string): string {
	const resolved = resolve(filePath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
