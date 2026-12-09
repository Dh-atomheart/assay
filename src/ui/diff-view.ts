/**
 * Diff rendering.
 *
 * Diffs are colored, never dumped raw. The classifier is intentionally
 * line-oriented so it works with unified diffs (`git diff`, `Read`-style
 * output) and with the `-old / +new` shape an Edit tool can produce.
 */

import type { Theme } from "./theme.ts";

const FILE_HEADER_RE = /^(?:---|\+\+\+)\s/;

function classify(line: string, theme: Theme): string {
	if (line.length === 0) return line;
	if (FILE_HEADER_RE.test(line)) return theme.bold(line);
	if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("new file mode") || line.startsWith("deleted file mode") || line.startsWith("similarity index") || line.startsWith("rename ")) {
		return theme.dim(line);
	}
	if (line.startsWith("@@")) return theme.cyan(line);
	if (line.startsWith("\\")) return theme.dim(line);
	if (line.startsWith("+")) return theme.green(line);
	if (line.startsWith("-")) return theme.red(line);
	return theme.gray(line);
}

export function colorizeDiff(diff: string, theme: Theme): string {
	if (!theme.color) return diff;
	const hadTrailingNewline = diff.endsWith("\n");
	const lines = diff.replace(/\r\n?/g, "\n").split("\n");
	if (hadTrailingNewline) lines.pop();
	const rendered = lines.map((line) => classify(line, theme)).join("\n");
	return hadTrailingNewline ? `${rendered}\n` : rendered;
}

/**
 * One-line summary for an edit: `Edit(src/app.ts) +12 −3`.
 * The plus/minus counts carry the color; the path stays quiet.
 */
export function renderEditSummary(path: string, added: number, removed: number, theme: Theme): string {
	const counts = `${theme.green(`+${added}`)} ${theme.red(`−${removed}`)}`;
	return `${theme.bold("Edit")}${theme.dim("(")}${theme.dim(path)}${theme.dim(")")} ${counts}`;
}
