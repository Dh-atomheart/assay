/**
 * Terminal width math.
 *
 * Everything the UI draws is measured in *columns*, not code units: an ANSI
 * escape is zero, a CJK character is two, a combining mark is zero. Getting
 * this wrong is what makes a box drift one character per Chinese message.
 */

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI, "");
}

/** East Asian wide/fullwidth ranges, and the zero-width ones we care about. */
function isZeroWidth(code: number): boolean {
	return (
		(code >= 0x0300 && code <= 0x036f) || // combining
		(code >= 0x200b && code <= 0x200f) || // zero-width spaces/marks
		(code >= 0xfe00 && code <= 0xfe0f) || // variation selectors
		code === 0xfeff
	);
}

function isWide(code: number): boolean {
	return (
		(code >= 0x1100 && code <= 0x115f) || // Hangul Jamo
		(code >= 0x2e80 && code <= 0x303e) || // CJK radicals, punctuation
		(code >= 0x3041 && code <= 0x33ff) || // kana, CJK symbols
		(code >= 0x3400 && code <= 0x4dbf) || // CJK ext A
		(code >= 0x4e00 && code <= 0x9fff) || // CJK unified
		(code >= 0xa000 && code <= 0xa4cf) || // Yi
		(code >= 0xac00 && code <= 0xd7a3) || // Hangul syllables
		(code >= 0xf900 && code <= 0xfaff) || // compatibility ideographs
		(code >= 0xfe30 && code <= 0xfe6f) || // CJK compatibility forms
		(code >= 0xff00 && code <= 0xff60) || // fullwidth forms
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1f64f) || // emoji
		(code >= 0x1f900 && code <= 0x1f9ff) ||
		(code >= 0x20000 && code <= 0x3fffd) // CJK ext B+
	);
}

export function charWidth(code: number): number {
	if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
	if (isZeroWidth(code)) return 0;
	if (isWide(code)) return 2;
	return 1;
}

export function visibleWidth(text: string): number {
	let width = 0;
	for (const char of stripAnsi(text)) width += charWidth(char.codePointAt(0) ?? 0);
	return width;
}

/** Truncate to `width` columns, keeping ANSI sequences and adding an ellipsis. */
export function truncateToWidth(text: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;

	const budget = width - visibleWidth(ellipsis);
	let out = "";
	let used = 0;
	let index = 0;
	const raw = text;

	while (index < raw.length && used < budget) {
		if (raw[index] === "\x1b") {
			// Copy the escape sequence through untouched.
			const match = /^\x1b\[[0-9;?]*[ -/]*[@-~]|^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(raw.slice(index));
			if (match) {
				out += match[0];
				index += match[0].length;
				continue;
			}
		}
		const code = raw.codePointAt(index) ?? 0;
		const char = String.fromCodePoint(code);
		const cells = charWidth(code);
		if (used + cells > budget) break;
		out += char;
		used += cells;
		index += char.length;
	}
	return `${out}\x1b[0m${ellipsis}`;
}

export function padToWidth(text: string, width: number): string {
	const current = visibleWidth(text);
	return current >= width ? text : text + " ".repeat(width - current);
}

/** Wrap plain text (no markup) to `width` columns, preserving explicit newlines. */
export function wrapToWidth(text: string, width: number): string[] {
	const lines: string[] = [];
	for (const paragraph of text.split("\n")) {
		if (paragraph.length === 0) {
			lines.push("");
			continue;
		}
		let current = "";
		let used = 0;
		for (const char of paragraph) {
			const cells = charWidth(char.codePointAt(0) ?? 0);
			if (used + cells > width && current.length > 0) {
				lines.push(current);
				current = "";
				used = 0;
			}
			current += char;
			used += cells;
		}
		lines.push(current);
	}
	return lines;
}

/** A horizontal rule of exactly `width` columns. */
export function rule(width: number, char = "─"): string {
	return char.repeat(Math.max(1, width));
}
