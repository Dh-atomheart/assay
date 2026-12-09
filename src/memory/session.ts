/**
 * Session notes: a per-session Markdown scratchpad under `.assay/notes/`.
 *
 * The transcript is the source of truth; notes are the small, human-readable
 * trail a user can skim after a long run. They never enter the model context
 * automatically.
 */

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const NOTES_DIR = join(".assay", "notes");

/** Append one timestamped note to `.assay/notes/<sessionId>.md` in the current directory. */
export function recordNote(sessionId: string, note: string): void {
	const trimmed = note.trim();
	if (!trimmed) return;

	const directory = join(process.cwd(), NOTES_DIR);
	mkdirSync(directory, { recursive: true });

	const fileName = safeFileName(sessionId);
	const filePath = join(directory, `${fileName}.md`);
	const header = existsSync(filePath) ? "" : `# Session notes: ${sessionId}\n`;
	const block = `\n## ${new Date().toISOString()}\n\n${trimmed}\n`;
	appendFileSync(filePath, `${header}${block}`, "utf8");
}

function safeFileName(sessionId: string): string {
	const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);
	return safe.length > 0 ? safe : "session";
}
