/**
 * Contextual completion for the prompt.
 *
 * Two triggers, deliberately simple:
 *   /prefix   → slash commands
 *   @prefix   → files in the working tree
 *
 * The file index is a bounded walk, cached for a few seconds. Completion is a
 * convenience; it must never be the reason a keystroke feels slow.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

export interface CommandHint {
	name: string;
	description: string;
}

export type SuggestionKind = "command" | "file";

export interface Suggestion {
	label: string;
	description?: string;
	/** Text that replaces the trigger token. */
	value: string;
	kind: SuggestionKind;
}

export interface CompletionResult {
	suggestions: Suggestion[];
	/** Buffer range replaced when a suggestion is accepted. */
	start: number;
	end: number;
}

const IGNORED = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".venv", "__pycache__"]);
const MAX_FILES = 4000;
const MAX_SUGGESTIONS = 7;

export function complete(
	buffer: string,
	cursor: number,
	commands: readonly CommandHint[],
	files: readonly string[],
): CompletionResult | null {
	const before = buffer.slice(0, cursor);

	const commandMatch = /^\/([A-Za-z0-9_-]*)$/.exec(before);
	if (commandMatch) {
		const prefix = commandMatch[1]!.toLowerCase();
		// Every matching command: the caller renders a scrolling window, so
		// "/" shows the full menu instead of an arbitrary first page.
		const suggestions = commands
			.filter((command) => command.name.toLowerCase().startsWith(prefix))
			.map((command) => ({
				label: `/${command.name}`,
				description: command.description,
				value: `/${command.name}`,
				kind: "command" as const,
			}));
		return suggestions.length > 0 ? { suggestions, start: 0, end: cursor } : null;
	}

	const fileMatch = /(^|\s)@([^\s@]*)$/.exec(before);
	if (fileMatch) {
		const prefix = (fileMatch[2] ?? "").toLowerCase();
		const scored = files
			.map((file) => ({ file, score: scorePath(file.toLowerCase(), prefix) }))
			.filter((entry) => entry.score > 0)
			.sort((a, b) => b.score - a.score || a.file.length - b.file.length)
			.slice(0, MAX_SUGGESTIONS);

		if (scored.length === 0) return null;
		const start = before.length - (fileMatch[2]?.length ?? 0) - 1;
		return {
			start,
			end: cursor,
			suggestions: scored.map(({ file }) => ({
				label: file,
				value: `@${file}`,
				kind: "file" as const,
			})),
		};
	}

	return null;
}

/** Prefix beats substring; shallower paths beat deep ones. */
function scorePath(file: string, prefix: string): number {
	if (prefix.length === 0) return Math.max(1, 100 - file.split("/").length);
	const base = file.slice(file.lastIndexOf("/") + 1);
	if (base.startsWith(prefix)) return 1000 - file.length;
	if (file.startsWith(prefix)) return 800 - file.length;
	const index = file.indexOf(prefix);
	if (index >= 0) return 500 - index - file.length;
	return 0;
}

export interface FileIndex {
	list(): string[];
	refresh(): void;
}

/**
 * Lazily walks the working tree once and reuses the result for a few seconds.
 * Symlinks are not followed; a cycle is not worth the 10 lines it saves.
 */
export function createFileIndex(cwd: string, ttlMs = 5_000): FileIndex {
	let files: string[] = [];
	let builtAt = 0;

	function walk(dir: string, prefix: string, budget: { left: number }): void {
		if (budget.left <= 0) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (budget.left <= 0) return;
			if (entry.name.startsWith(".") && entry.name !== ".assay") continue;
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (IGNORED.has(entry.name)) continue;
				walk(path.join(dir, entry.name), relative, budget);
				continue;
			}
			if (!entry.isFile()) continue;
			files.push(relative);
			budget.left -= 1;
		}
	}

	return {
		list(): string[] {
			const now = Date.now();
			if (files.length === 0 || now - builtAt > ttlMs) {
				files = [];
				walk(process.cwd() === cwd ? cwd : cwd, "", { left: MAX_FILES });
				builtAt = now;
			}
			return files;
		},
		refresh(): void {
			builtAt = 0;
		},
	};
}
