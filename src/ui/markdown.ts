/**
 * Markdown-lite rendering for a terminal.
 *
 * This is deliberately not a CommonMark implementation. It covers the
 * shapes a coding agent actually emits — headings, lists, fenced code,
 * inline code, links, quotes, rules — and keeps every construct safe to
 * print one line at a time while a message is still streaming.
 *
 * The renderer and the streaming UI share these helpers so a line looks
 * identical whether it arrived in one chunk or forty.
 */

import type { Theme } from "./theme.ts";
import { truncateToWidth, visibleWidth } from "./width.ts";

export interface MarkdownOptions {
	/** Wrap paragraphs and list items at this many visible columns. */
	width?: number;
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*(.*)$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const QUOTE_RE = /^\s{0,3}((?:>\s*)+)(.*)$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;

// ---------------------------------------------------------------------------
// Fences
// ---------------------------------------------------------------------------

function fenceWidth(width?: number): number {
	const requested = width && width > 8 ? width : 60;
	return Math.max(20, Math.min(requested, 120));
}

/** Returns the info string when `line` opens (or closes) a fenced block. */
export function fenceStartInfo(line: string): string | null {
	const match = FENCE_RE.exec(line);
	if (!match) return null;
	return (match[2] ?? "").trim();
}

export function fenceOpen(info: string, theme: Theme, width?: number): string {
	const total = fenceWidth(width);
	const label = info.trim().split(/\s+/)[0] ?? "";
	if (label.length === 0) {
		return theme.dim(`  ┌${"─".repeat(Math.max(3, total - 3))}`);
	}
	const fill = Math.max(3, total - 6 - label.length);
	return theme.dim(`  ┌─ ${label} ${"─".repeat(fill)}`);
}

export function fenceContent(line: string, theme: Theme, language = ""): string {
	return `  ${theme.dim("│")} ${highlightCodeLine(line, language, theme)}`;
}

export function fenceClose(theme: Theme, width?: number): string {
	const total = fenceWidth(width);
	return theme.dim(`  └${"─".repeat(Math.max(3, total - 3))}`);
}

// ---------------------------------------------------------------------------
// Inline formatting
// ---------------------------------------------------------------------------

const CODE_SPAN_RE = /(`+)([\s\S]*?)\1/g;
const LINK_RE = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const ESCAPE_RE = /\\([\\`*_{}[\]()#+.!~>-])/g;
const SLOT_RE = /\u0000(\d+)\u0000/g;

/** Render emphasis, inline code, links and escapes on a single line. */
export function renderInline(text: string, theme: Theme): string {
	const slots: string[] = [];
	const protect = (value: string): string => {
		slots.push(value);
		return `\u0000${slots.length - 1}\u0000`;
	};

	// Keep the backslash: `\.config` is a Windows path far more often than it is
	// an escaped dot. Protecting the whole pair still suppresses emphasis.
	let out = text.replace(ESCAPE_RE, (match: string) => protect(match));
	out = out.replace(CODE_SPAN_RE, (_match, _ticks: string, code: string) => protect(theme.cyan(code)));
	out = out.replace(LINK_RE, (_match, label: string, url: string) => {
		return protect(`${label}${theme.dim(` (${url})`)}`);
	});
	out = out.replace(/\*\*([^*\n]+?)\*\*/g, (_match, body: string) => theme.bold(body));
	out = out.replace(/__([^_\n]+?)__/g, (_match, body: string) => theme.bold(body));
	out = out.replace(/~~([^~\n]+?)~~/g, (_match, body: string) => theme.dim(body));
	// Emphasis markers are consumed but the text stays readable; a terminal
	// has no reliable italic, so de-emphasize instead of pretending.
	out = out.replace(/(^|[\s([{])?\*([^*\n]+?)\*(?=$|[\s)\]},.;:!?])/g, (_match, lead: string | undefined, body: string) => {
		return `${lead ?? ""}${theme.dim(body)}`;
	});
	out = out.replace(/(^|[\s([{])?_([^_\n]+?)_(?=$|[\s)\]},.;:!?])/g, (_match, lead: string | undefined, body: string) => {
		return `${lead ?? ""}${theme.dim(body)}`;
	});

	return out.replace(SLOT_RE, (_match, index: string) => slots[Number(index)] ?? "");
}

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

function wrapText(text: string, width?: number): string[] {
	if (!width || width < 10 || text.length <= width) return [text];
	const words = text.split(" ");
	const lines: string[] = [];
	let current = "";
	for (const word of words) {
		if (current.length === 0) {
			current = word;
		} else if (current.length + 1 + word.length <= width) {
			current += ` ${word}`;
		} else {
			lines.push(current);
			current = word;
		}
	}
	if (current.length > 0 || lines.length === 0) lines.push(current);
	return lines;
}

// ---------------------------------------------------------------------------
// Block rendering
// ---------------------------------------------------------------------------

function pushBlank(out: string[]): void {
	if (out.length > 0 && out[out.length - 1] !== "") out.push("");
}

function indentWidth(prefix: string): number {
	return prefix.replace(/\t/g, "  ").length;
}

/**
 * Render one non-fenced line as a complete terminal line.
 * Used both by the static renderer and the streaming renderer.
 */
export function renderMarkdownLine(line: string, theme: Theme, opts: MarkdownOptions = {}): string {
	const width = opts.width && opts.width > 0 ? opts.width : undefined;
	const source = line.replace(/\t/g, "  ");

	if (source.trim() === "") return "";

	if (HR_RE.test(source)) {
		return theme.dim("─".repeat(Math.min(width ?? 40, 60)));
	}

	const heading = HEADING_RE.exec(source);
	if (heading) {
		return theme.bold(renderInline(heading[2] ?? "", theme));
	}

	const quote = QUOTE_RE.exec(source);
	if (quote) {
		const prefix = quote[1] ?? ">";
		const depth = Math.max(1, (prefix.match(/>/g) ?? []).length);
		const bar = "│ ".repeat(depth);
		const content = quote[2] ?? "";
		const avail = width ? Math.max(10, width - bar.length) : undefined;
		return wrapText(content, avail)
			.map((part) => theme.dim(`${bar}${renderInline(part, theme)}`))
			.join("\n");
	}

	const list = LIST_RE.exec(source);
	if (list) {
		const indentLen = indentWidth(list[1] ?? "");
		const level = Math.floor(indentLen / 2);
		const indent = "  ".repeat(level);
		const marker = list[2] ?? "-";
		const bullet = /^\d/.test(marker) ? marker.replace(/\)$/, ".") : "•";
		const content = list[3] ?? "";
		const avail = width ? Math.max(10, width - indent.length - bullet.length - 1) : undefined;
		const parts = wrapText(content, avail);
		const first = `${indent}${theme.cyan(bullet)} ${renderInline(parts[0] ?? "", theme)}`;
		const rest = parts.slice(1).map((part) => {
			return `${indent}${" ".repeat(bullet.length + 1)}${renderInline(part, theme)}`;
		});
		return [first, ...rest].join("\n");
	}

	return wrapText(source, width)
		.map((part) => renderInline(part, theme))
		.join("\n");
}

export function renderMarkdown(text: string, theme: Theme, opts: MarkdownOptions = {}): string {
	const width = opts.width && opts.width > 0 ? opts.width : undefined;
	const normalized = text.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	// The final newline is a terminator, not a line of content. Without
	// this, an unclosed fence would grow a phantom empty `│` row.
	if (normalized.endsWith("\n") && lines[lines.length - 1] === "") lines.pop();
	const out: string[] = [];
	let inFence = false;
	let fenceLang = "";
	let tableRows: string[] = [];

	for (const rawLine of lines) {
		const line = rawLine.replace(/\t/g, "  ");

		if (inFence) {
			if (fenceStartInfo(line) !== null) {
				out.push(fenceClose(theme, width));
				inFence = false;
				fenceLang = "";
			} else {
				out.push(fenceContent(line, theme, fenceLang));
			}
			continue;
		}

		const info = fenceStartInfo(line);
		if (info !== null) {
			if (tableRows.length > 0) {
				out.push(...renderTable(tableRows, theme, width ?? 80));
				tableRows = [];
			}
			pushBlank(out);
			out.push(fenceOpen(info, theme, width));
			fenceLang = info;
			inFence = true;
			continue;
		}

		if (isTableRow(line)) {
			tableRows.push(line);
			continue;
		}
		if (tableRows.length > 0) {
			out.push(...renderTable(tableRows, theme, width ?? 80));
			tableRows = [];
		}

		if (line.trim() === "") {
			pushBlank(out);
			continue;
		}

		if (HR_RE.test(line)) {
			pushBlank(out);
			out.push(theme.dim("─".repeat(Math.min(width ?? 40, 60))));
			pushBlank(out);
			continue;
		}

		const heading = HEADING_RE.exec(line);
		if (heading) {
			pushBlank(out);
			out.push(theme.bold(renderInline(heading[2] ?? "", theme)));
			pushBlank(out);
			continue;
		}

		// A rendered line can span several terminal lines (wrapped text,
		// nested quote prefixes); keep them as separate output lines.
		for (const part of renderMarkdownLine(line, theme, opts).split("\n")) {
			out.push(part);
		}
	}

	if (tableRows.length > 0) out.push(...renderTable(tableRows, theme, width ?? 80));
	if (inFence) out.push(fenceClose(theme, width));

	while (out.length > 0 && out[out.length - 1] === "") out.pop();
	if (out.length === 0) return "";
	return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Syntax highlighting (small, line-oriented, no dependency)
// ---------------------------------------------------------------------------

const KEYWORDS = new Set([
	"abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
	"debugger", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally",
	"for", "from", "function", "get", "if", "implements", "import", "in", "instanceof", "interface",
	"is", "let", "new", "null", "of", "package", "private", "protected", "public", "readonly", "return",
	"set", "static", "super", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined",
	"var", "void", "while", "yield",
	"def", "elif", "lambda", "None", "nonlocal", "pass", "raise", "self", "True", "False", "with",
	"fn", "impl", "match", "mod", "mut", "pub", "struct", "trait", "use",
]);

const HASH_COMMENT_LANGS = new Set(["python", "py", "sh", "bash", "shell", "zsh", "yml", "yaml", "toml", "ruby"]);
const SLASH_COMMENT_LANGS = new Set([
	"ts", "tsx", "js", "jsx", "json", "jsonc", "go", "rust", "rs", "java", "c", "cpp", "cs", "swift", "kotlin",
]);

function languageOf(info: string): string {
	return (info.trim().split(/\s+/)[0] ?? "").toLowerCase();
}

/** Colour one line of a fenced block; unknown languages pass through. */
export function highlightCodeLine(line: string, language: string, theme: Theme): string {
	const lang = languageOf(language);
	if (!theme.color || line.length === 0) return line;
	if (!HASH_COMMENT_LANGS.has(lang) && !SLASH_COMMENT_LANGS.has(lang) && lang !== "sql") return line;

	let out = "";
	let index = 0;
	while (index < line.length) {
		const char = line[index] ?? "";
		const rest = line.slice(index);

		if (HASH_COMMENT_LANGS.has(lang) && char === "#") {
			out += theme.dim(rest);
			break;
		}
		if ((SLASH_COMMENT_LANGS.has(lang) || lang === "sql") && rest.startsWith("//")) {
			out += theme.dim(rest);
			break;
		}
		if (lang === "sql" && rest.startsWith("--")) {
			out += theme.dim(rest);
			break;
		}

		if (char === "\"" || char === "'" || char === "`") {
			let end = index + 1;
			while (end < line.length) {
				if (line[end] === "\\") {
					end += 2;
					continue;
				}
				if (line[end] === char) {
					end += 1;
					break;
				}
				end += 1;
			}
			out += theme.green(line.slice(index, end));
			index = end;
			continue;
		}

		if (/[0-9]/.test(char) && !/[A-Za-z0-9_$]/.test(line[index - 1] ?? "")) {
			let end = index + 1;
			while (end < line.length && /[0-9a-fA-FxX._]/.test(line[end] ?? "")) end += 1;
			out += theme.yellow(line.slice(index, end));
			index = end;
			continue;
		}

		if (/[A-Za-z_$]/.test(char)) {
			let end = index + 1;
			while (end < line.length && /[A-Za-z0-9_$]/.test(line[end] ?? "")) end += 1;
			const word = line.slice(index, end);
			out += KEYWORDS.has(word) ? theme.cyan(word) : word;
			index = end;
			continue;
		}

		out += char;
		index += 1;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const TABLE_ROW_RE = /^\s*\|/;

export function isTableRow(line: string): boolean {
	return TABLE_ROW_RE.test(line);
}

function splitTableRow(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	const cells: string[] = [];
	let current = "";
	let escaped = false;
	for (const char of trimmed) {
		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}
		if (char === "\\") {
			current += char;
			escaped = true;
			continue;
		}
		if (char === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	cells.push(current.trim());
	return cells;
}

function isSeparatorRow(cells: string[]): boolean {
	return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, "")));
}

/** Render buffered table rows with aligned columns that fit `width`. */
export function renderTable(rows: string[], theme: Theme, width = 80): string[] {
	const parsed = rows.map(splitTableRow).filter((cells) => cells.length > 0);
	if (parsed.length === 0) return [];
	const separatorIndex = parsed.findIndex((cells, index) => index > 0 && isSeparatorRow(cells));
	const header = parsed[0] ?? [];
	const body = parsed.filter((_cells, index) => index !== 0 && index !== separatorIndex);

	const columns = Math.max(header.length, ...body.map((cells) => cells.length));
	const natural: number[] = [];
	for (let column = 0; column < columns; column += 1) {
		const values = [header[column] ?? "", ...body.map((cells) => cells[column] ?? "")];
		natural.push(Math.max(4, ...values.map((value) => visibleWidth(value))));
	}

	const available = Math.max(20, width - 4);
	let total = natural.reduce((sum, value) => sum + value, 0) + (columns - 1) * 3;
	while (total > available) {
		const widest = natural.indexOf(Math.max(...natural));
		if ((natural[widest] ?? 0) <= 4) break;
		natural[widest] = (natural[widest] ?? 4) - 1;
		total -= 1;
	}

	const cell = (value: string, column: number, paint: (text: string) => string): string => {
		const target = natural[column] ?? 4;
		const text = paint(value);
		const padding = Math.max(0, target - visibleWidth(value));
		return `${truncateToWidth(text, target)}${" ".repeat(padding)}`;
	};

	const line = (cells: string[], paint: (text: string) => string): string =>
		`  ${cells.slice(0, columns).map((value, column) => cell(value, column, paint)).join(theme.dim(" │ "))}`;

	const output = [line(Array.from({ length: columns }, (_, column) => header[column] ?? ""), (text) => theme.bold(text))];
	output.push(`  ${natural.map((size) => "─".repeat(size)).join(theme.dim("─┼─"))}`);
	for (const cells of body) output.push(line(cells, (text) => text));
	return output;
}
