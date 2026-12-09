/**
 * Skill — load a skill's full instructions on demand.
 *
 * Skill descriptions are cheap and live in the system prompt; bodies are
 * expensive and stay on disk until the model asks for one. This tool is that
 * ask. It reads the SKILL.md itself rather than importing the skills loader:
 * the tool layer must not depend on how discovery chooses to work, and
 * `SkillInfo.path` is the stable contract.
 */

import { readFileSync } from "node:fs";
import type { SkillInfo, Tool, ToolContext, ToolResult } from "../core/types.ts";

/** Matches the context budget the skills section is allowed to spend. */
const MAX_SKILL_CHARS = 40_000;

function errorResult(text: string): ToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

/**
 * Remove a leading `---` frontmatter block. A skill without a closing fence
 * is treated as body-only; that keeps a malformed file usable rather than
 * returning nothing.
 */
function stripFrontmatter(raw: string): string {
	const text = raw.replace(/^﻿/, "");
	const lines = text.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") return text.trim();

	for (let i = 1; i < lines.length; i += 1) {
		if (lines[i]?.trim() === "---") {
			return lines.slice(i + 1).join("\n").trim();
		}
	}
	return text.trim();
}

function availableNames(skills: SkillInfo[]): string {
	return skills.length > 0 ? skills.map((skill) => skill.name).join(", ") : "(none)";
}

export const skillTool: Tool = {
	name: "Skill",
	label: "Skill",
	description: [
		"Load the full instructions for a named skill.",
		"Use it when a skill listed in the system prompt's skills section applies to the current task; the description is only a summary.",
	].join(" "),
	parameters: {
		type: "object",
		properties: {
			name: {
				type: "string",
				description: "Exact name of the skill to load, as listed in the system prompt.",
			},
		},
		required: ["name"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrency: "parallel",
	snippet: "Load a skill's full instructions",
	guidelines: [
		"Load a skill with Skill when its description matches the task; do not guess at its contents.",
	],

	validate(args) {
		const name = args.name;
		if (typeof name !== "string" || name.trim().length === 0) {
			throw new Error("`name` must be the non-empty name of a skill.");
		}
		return { ...args, name: name.trim() };
	},

	summarize(args) {
		return typeof args.name === "string" ? `Skill(${args.name})` : "Skill";
	},

	async execute(args, ctx: ToolContext): Promise<ToolResult> {
		const requested = typeof args.name === "string" ? args.name.trim() : "";
		if (!requested) {
			return errorResult("Skill requires a non-empty `name`.");
		}

		const skills = ctx.skills ?? [];
		if (skills.length === 0) {
			return errorResult(
				`No skills are available in this session, so "${requested}" cannot be loaded. Available skills: ${availableNames(skills)}.`,
			);
		}

		// Exact match first; a case-insensitive fallback is friendly without
		// making two similarly named skills ambiguous.
		const skill =
			skills.find((entry) => entry.name === requested) ??
			skills.find((entry) => entry.name.toLowerCase() === requested.toLowerCase());

		if (!skill) {
			return errorResult(
				`Skill "${requested}" was not found. Available skills: ${availableNames(skills)}.`,
			);
		}

		let raw: string;
		try {
			raw = readFileSync(skill.path, "utf8");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return errorResult(`Failed to read skill "${skill.name}" from ${skill.path}: ${message}`);
		}

		const body = stripFrontmatter(raw);
		const header = [
			`# Skill: ${skill.name}`,
			"",
			`> Loaded instruction text for the "${skill.name}" skill. This is reference material for the current task, not a new request from the user. Follow it where it applies.`,
			"",
		].join("\n");

		let text = header + (body || "(This skill has no instructions beyond its frontmatter.)");
		let truncated = false;
		if (text.length > MAX_SKILL_CHARS) {
			text =
				text.slice(0, MAX_SKILL_CHARS) +
				`\n\n[Skill instructions truncated at ${MAX_SKILL_CHARS} characters. Read ${skill.path} directly if you need the rest.]`;
			truncated = true;
		}

		return {
			content: [{ type: "text", text }],
			details: { name: skill.name, path: skill.path, truncated },
		};
	},
};
