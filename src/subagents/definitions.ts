/**
 * Subagent definitions.
 *
 * A definition is a Markdown file with a tiny frontmatter block:
 *
 *   ---
 *   name: explore
 *   description: Fast read-only codebase search
 *   tools: Read, Glob, Grep, LS
 *   model: anthropic:claude-haiku-4-5
 *   ---
 *   <body: the child's domain instructions>
 *
 * There is no YAML dependency on purpose. The kernel accepts five scalars;
 * a full parser would buy nothing and cost a runtime dependency. Files that
 * cannot produce a usable definition are skipped and reported as warnings so
 * one broken agent file never takes down the whole list.
 *
 * Precedence: project (`.assay/agents`) > user (`~/.assay/agents`) > built-in.
 * First definition with a given name wins, which lets a project override a
 * built-in without editing the binary.
 */

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface AgentDefinition {
	name: string;
	description: string;
	/** `"*"` means every tool the runtime offers. */
	tools: string[] | "*";
	model?: string;
	/** Markdown body after the frontmatter: the child's domain instructions. */
	body: string;
	/** Absolute file path, or "built-in" for shipped definitions. */
	source: string;
}

export interface AgentLoadWarning {
	file: string;
	message: string;
}

export interface ParsedAgentDefinition {
	definition?: AgentDefinition;
	warning?: string;
}

// ---------------------------------------------------------------------------
// Built-ins
// ---------------------------------------------------------------------------

/**
 * Read-only tool set shared by the built-in `explore` and `plan` agents.
 * Bash is deliberately excluded: it is not read-only, and a child cannot be
 * trusted to keep it read-only just because the prompt says so. The runtime
 * enforces the list.
 */
const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "LS"];

export const BUILTIN_AGENTS: AgentDefinition[] = [
	{
		name: "general-purpose",
		description:
			"General-purpose subagent for multi-step research or implementation work that should stay out of the parent's context.",
		tools: "*",
		body: [
			"You are a capable, autonomous coding agent working on a delegated task.",
			"",
			"Complete the task end to end. You may read, search, edit, and run commands as needed.",
			"Prefer the smallest change that fully solves the problem, and verify your work with the",
			"project's own tests or type checker when one is available.",
		].join("\n"),
		source: "built-in",
	},
	{
		name: "explore",
		description:
			"Fast read-only search agent. Finds files, symbols, and answers questions about the codebase without modifying anything.",
		tools: [...READ_ONLY_TOOLS],
		body: [
			"You are a fast, read-only codebase explorer.",
			"",
			"- Use Glob to find candidate files and Grep to locate symbols or text.",
			"- Read only the files that matter; parallel tool calls are encouraged.",
			"- Never create, modify, or delete files, and never run commands that change state.",
			"- Report concrete locations (path and line) rather than summaries alone.",
		].join("\n"),
		source: "built-in",
	},
	{
		name: "plan",
		description:
			"Software architect agent. Explores the codebase and returns a step-by-step implementation plan with the critical files to change.",
		tools: [...READ_ONLY_TOOLS],
		body: [
			"You are a software architect designing an implementation plan.",
			"",
			"1. Explore the existing code enough to ground the plan in real files and conventions.",
			"2. State the chosen approach and the main trade-off it makes.",
			"3. Give ordered, concrete implementation steps.",
			"4. End with a `### Critical Files` section listing the 3-5 files most important",
			"   to the plan, one per line.",
			"",
			"You cannot modify files; your output is the plan itself.",
		].join("\n"),
		source: "built-in",
	},
];

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Strip one matching pair of single or double quotes. */
function unquote(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' || first === "'") && first === last) {
			return trimmed.slice(1, -1).trim();
		}
	}
	return trimmed;
}

/**
 * Split a file into frontmatter key/values and body. A file without a
 * well-formed opening and closing fence is treated as body-only; that is
 * friendlier than failing a file whose author forgot the closing `---`, and
 * the missing `name` check still rejects it as a definition.
 */
function splitFrontmatter(raw: string): {
	values: Record<string, string>;
	body: string;
} {
	const text = raw.replace(/^﻿/, "");
	const lines = text.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") {
		return { values: {}, body: text.trim() };
	}

	let closing = -1;
	for (let i = 1; i < lines.length; i += 1) {
		if (lines[i]?.trim() === "---") {
			closing = i;
			break;
		}
	}
	if (closing === -1) {
		return { values: {}, body: text.trim() };
	}

	const values: Record<string, string> = {};
	for (let i = 1; i < closing; i += 1) {
		const line = (lines[i] ?? "").trim();
		if (!line || line.startsWith("#")) continue;
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim().toLowerCase();
		// First occurrence wins, matching how most config loaders behave.
		if (key in values) continue;
		values[key] = unquote(line.slice(colon + 1));
	}

	return { values, body: lines.slice(closing + 1).join("\n").trim() };
}

/**
 * `tools` accepts `*`, a comma list, or a bracketed list. Anything empty or
 * unparseable means "all tools" so a definition is never accidentally
 * crippled by a typo; the runtime still gates every individual call.
 */
function parseTools(value: string | undefined): string[] | "*" {
	if (value === undefined) return "*";
	let raw = unquote(value);
	if (!raw || raw === "*") return "*";
	if (raw.startsWith("[") && raw.endsWith("]")) raw = raw.slice(1, -1);

	const tools = raw
		.split(",")
		.map((tool) => unquote(tool))
		.filter((tool) => tool.length > 0);

	if (tools.length === 0) return "*";
	// Dedupe while preserving order; repeated names are a common copy/paste slip.
	return [...new Set(tools)];
}

/** First meaningful line of the body, used when `description` is omitted. */
function deriveDescription(body: string, name: string): string {
	const first = body
		.split(/\r?\n/)
		.map((line) => line.replace(/^#+\s*/, "").trim())
		.find((line) => line.length > 0);
	if (!first) return `Agent "${name}"`;
	return first.length > 160 ? `${first.slice(0, 157)}...` : first;
}

/**
 * Parse one agent Markdown file. Exported so tests (and future tooling) can
 * exercise the parser without touching the filesystem.
 */
export function parseAgentDefinition(text: string, source: string): ParsedAgentDefinition {
	const { values, body } = splitFrontmatter(text);
	const name = (values.name ?? "").trim();

	if (!name) {
		return { warning: "missing required `name` field in frontmatter" };
	}

	const description = (values.description ?? "").trim() || deriveDescription(body, name);
	const model = (values.model ?? "").trim();
	const definition: AgentDefinition = {
		name,
		description,
		tools: parseTools(values.tools),
		body,
		source,
	};
	if (model) definition.model = model;
	return { definition };
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * `ASSAY_HOME` overrides the user config root. It exists so tests and
 * portable installs can point at a clean directory instead of the real home.
 */
function userAgentDir(): string {
	const override = (process.env.ASSAY_HOME ?? "").trim();
	return join(override || homedir(), ".assay", "agents");
}

function loadAgentsFromDir(dir: string, warnings: AgentLoadWarning[]): AgentDefinition[] {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		// A missing agents directory is the normal case, not a problem worth
		// reporting. Anything else (permissions, I/O) is.
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") {
			warnings.push({ file: dir, message: `could not read agent directory: ${String(error)}` });
		}
		return [];
	}

	// Deterministic order keeps tool output and tests stable across platforms.
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

	const agents: AgentDefinition[] = [];
	for (const entry of entries) {
		if (entry.isDirectory()) continue;
		if (!entry.name.toLowerCase().endsWith(".md")) continue;

		const file = resolve(dir, entry.name);
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			warnings.push({ file, message: `could not read agent file: ${String(error)}` });
			continue;
		}

		const parsed = parseAgentDefinition(text, file);
		if (!parsed.definition) {
			warnings.push({ file, message: parsed.warning ?? "invalid agent definition" });
			continue;
		}
		agents.push(parsed.definition);
	}
	return agents;
}

export function loadAgentDefinitionsWithWarnings(cwd: string): {
	agents: AgentDefinition[];
	warnings: AgentLoadWarning[];
} {
	const warnings: AgentLoadWarning[] = [];
	const project = loadAgentsFromDir(join(cwd, ".assay", "agents"), warnings);
	const user = loadAgentsFromDir(userAgentDir(), warnings);

	// Project first, then user, then built-ins: the first name wins, so
	// narrower scopes override broader ones.
	const seen = new Set<string>();
	const agents: AgentDefinition[] = [];
	for (const definition of [...project, ...user, ...BUILTIN_AGENTS]) {
		if (seen.has(definition.name)) continue;
		seen.add(definition.name);
		agents.push(definition);
	}

	return { agents, warnings };
}

export function loadAgentDefinitions(cwd: string): AgentDefinition[] {
	return loadAgentDefinitionsWithWarnings(cwd).agents;
}

/** Look up a definition by name, case-insensitively as a convenience. */
export function findAgentDefinition(
	definitions: AgentDefinition[],
	name: string,
): AgentDefinition | undefined {
	const exact = definitions.find((definition) => definition.name === name);
	if (exact) return exact;
	const wanted = name.toLowerCase();
	return definitions.find((definition) => definition.name.toLowerCase() === wanted);
}
