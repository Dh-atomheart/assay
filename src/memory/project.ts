/**
 * Project memory: the notes a repository keeps for the agent.
 *
 * Memory is ordinary Markdown (`ASSAY.md`), discovered with the same rules as
 * the system prompt's project section. Nothing is hidden in a database: a
 * user can read, edit, or delete the file and the next run sees the change.
 */

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { discoverContextFiles } from "../core/context.ts";

const MEMORY_DIR = ".assay";
const MEMORY_FILE = "ASSAY.md";

const STARTER_TEMPLATE = `# Project memory

Notes assay should carry into every session in this repository. Keep entries
short and concrete; edit or delete anything that stops being true.

## Commands

- Install:
- Test:
- Typecheck:

## Conventions

-

## Gotchas

-
`;

/**
 * Load the memory/instruction files visible from `cwd` (same discovery as the
 * system prompt). Returns the joined text and the absolute paths read.
 */
export function loadProjectMemory(cwd: string, names?: string[]): { text: string; files: string[] } {
	const discovered = discoverContextFiles(cwd, names);
	const text = discovered
		.map((file) => `## ${file.path}\n\n${file.content.trim()}`)
		.join("\n\n");
	return { text, files: discovered.map((file) => file.path) };
}

/**
 * Ensure `<cwd>/.assay/ASSAY.md` exists and return its absolute path. An
 * existing file is never modified.
 */
export function ensureMemoryFile(cwd: string): string {
	const filePath = join(resolve(cwd), MEMORY_DIR, MEMORY_FILE);
	if (existsSync(filePath)) return filePath;

	mkdirSync(dirname(filePath), { recursive: true });
	try {
		writeFileSync(filePath, STARTER_TEMPLATE, { encoding: "utf8", flag: "wx" });
	} catch (error) {
		// A concurrent creator is fine: the file exists, which is all we promised.
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return filePath;
}

/** Append a note to the project memory file, creating it when needed. */
export function appendToMemory(cwd: string, text: string): void {
	const trimmed = text.trim();
	if (!trimmed) return;
	const filePath = ensureMemoryFile(cwd);
	appendFileSync(filePath, `\n${trimmed}\n`, "utf8");
}
