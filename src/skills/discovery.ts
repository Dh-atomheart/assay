/**
 * Skill discovery.
 *
 * A skill is a directory containing `SKILL.md`: YAML-ish frontmatter with a
 * required `description`, then instructions. The prompt only ever sees name
 * and description; `loadSkill` reads the body when the model asks for it.
 *
 * Discovery order (first name wins): `<cwd>/.assay/skills`,
 * `<cwd>/.skills`, then `~/.assay/skills`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SkillInfo } from "../core/types.ts";

export interface Skill {
	info: SkillInfo;
	body: string;
}

const SKILL_FILE = "SKILL.md";

/** Find all valid skills for `cwd`. Missing directories and invalid files are skipped. */
export function discoverSkills(cwd: string): SkillInfo[] {
	const roots = [
		join(resolve(cwd), ".assay", "skills"),
		join(resolve(cwd), ".skills"),
		join(homedir(), ".assay", "skills"),
	];

	const byName = new Map<string, SkillInfo>();
	for (const root of roots) {
		for (const skill of scanSkillDirectory(root)) {
			if (!byName.has(skill.name)) byName.set(skill.name, skill);
		}
	}
	return [...byName.values()];
}

/** Read a skill's full body. The returned info reflects the file's frontmatter. */
export function loadSkill(skill: SkillInfo): Skill {
	const text = readFileSync(skill.path, "utf8");
	const { data, body } = parseFrontmatter(text);
	const name = (data.name ?? "").trim() || skill.name;
	const description = (data.description ?? "").trim() || skill.description;
	return {
		info: { name, description, path: skill.path, dir: skill.dir },
		body,
	};
}

/**
 * Parse a leading `---` frontmatter block. Values are strings; a missing or
 * unterminated block yields no data and leaves the whole text as the body.
 * Supports quoted scalars, `#` comments, and `|` / `>` block scalars.
 */
export function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
	const normalized = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");

	if (lines.length === 0 || lines[0]!.trim() !== "---") {
		return { data: {}, body: normalized.trim() };
	}

	let closing = -1;
	for (let index = 1; index < lines.length; index += 1) {
		if (lines[index]!.trim() === "---") {
			closing = index;
			break;
		}
	}
	if (closing === -1) {
		return { data: {}, body: normalized.trim() };
	}

	const frontmatter = lines.slice(1, closing);
	const data: Record<string, string> = {};

	for (let index = 0; index < frontmatter.length; index += 1) {
		const line = frontmatter[index]!;
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		if (/^\s/.test(line)) continue; // indented content belongs to a parent key

		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue;
		const raw = line.slice(colon + 1).trim();

		if (/^[|>][+-]?$/.test(raw)) {
			const block: string[] = [];
			let cursor = index + 1;
			while (cursor < frontmatter.length) {
				const next = frontmatter[cursor]!;
				if (next.trim() === "") {
					block.push("");
					cursor += 1;
					continue;
				}
				if (!/^\s/.test(next)) break;
				block.push(next);
				cursor += 1;
			}
			while (block.length > 0 && block[block.length - 1] === "") block.pop();

			const firstContent = block.find((entry) => entry.trim().length > 0);
			const indent = firstContent ? (firstContent.match(/^(\s+)/)?.[1]?.length ?? 0) : 0;
			const dedented = block.map((entry) => (entry.length >= indent ? entry.slice(indent) : entry.trimStart()));
			data[key] = raw.startsWith(">") ? dedented.join(" ").replace(/\s+/g, " ").trim() : dedented.join("\n").trim();
			index = cursor - 1;
			continue;
		}

		data[key] = parseScalar(raw);
	}

	return { data, body: lines.slice(closing + 1).join("\n").trim() };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function scanSkillDirectory(directory: string): SkillInfo[] {
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return [];
	}

	const skills: SkillInfo[] = [];
	for (const name of names.sort((a, b) => a.localeCompare(b))) {
		const skillDir = join(directory, name);
		if (!isDirectory(skillDir)) continue;

		const filePath = join(skillDir, SKILL_FILE);
		if (!isFile(filePath)) continue;

		let text: string;
		try {
			text = readFileSync(filePath, "utf8");
		} catch {
			continue;
		}

		const { data } = parseFrontmatter(text);
		const description = (data.description ?? "").trim();
		if (!description) continue;

		const declaredName = (data.name ?? "").trim();
		skills.push({
			name: declaredName || name,
			description,
			path: resolve(filePath),
			dir: resolve(skillDir),
		});
	}
	return skills;
}

function parseScalar(raw: string): string {
	if (raw.startsWith('"')) {
		const end = raw.lastIndexOf('"');
		if (end > 0) {
			try {
				const parsed: unknown = JSON.parse(raw.slice(0, end + 1));
				if (typeof parsed === "string") return parsed;
			} catch {
				// Fall through to the plain unquote.
			}
			return raw.slice(1, end);
		}
	}
	if (raw.startsWith("'")) {
		const end = raw.lastIndexOf("'");
		if (end > 0) return raw.slice(1, end).replace(/''/g, "'");
	}

	const comment = raw.search(/\s#/);
	return (comment >= 0 ? raw.slice(0, comment) : raw).trim();
}

function isDirectory(filePath: string): boolean {
	try {
		return statSync(filePath).isDirectory();
	} catch {
		return false;
	}
}

function isFile(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}
