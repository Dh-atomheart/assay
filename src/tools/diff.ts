/**
 * Unified diff generation for the Edit tool.
 *
 * Line diffing is LCS-based: the common prefix and suffix are trimmed first,
 * then a linear-space table finds the longest common subsequence in the middle.
 * Very large middles fall back to a delete-then-add block so a pathological
 * edit cannot allocate a matrix the size of both files.
 */

type OpKind = "eq" | "del" | "add";

interface DiffOp {
	kind: OpKind;
	text: string;
}

interface DiffEntry extends DiffOp {
	/** 0-based line index on the old side, when the op consumes one. */
	oldIndex?: number;
	/** 0-based line index on the new side, when the op consumes one. */
	newIndex?: number;
	/** Old-side line number before this op (0-based count). */
	oldBefore: number;
	/** New-side line number before this op (0-based count). */
	newBefore: number;
}

const MAX_LCS_CELLS = 4_000_000;

function splitDiffLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function diffMiddle(oldLines: string[], newLines: string[]): DiffOp[] {
	const oldCount = oldLines.length;
	const newCount = newLines.length;
	if (oldCount === 0) return newLines.map((text) => ({ kind: "add", text }));
	if (newCount === 0) return oldLines.map((text) => ({ kind: "del", text }));
	if (oldCount * newCount > MAX_LCS_CELLS) {
		return [
			...oldLines.map((text): DiffOp => ({ kind: "del", text })),
			...newLines.map((text): DiffOp => ({ kind: "add", text })),
		];
	}

	const width = newCount + 1;
	const table = new Int32Array((oldCount + 1) * width);
	for (let oldIndex = 1; oldIndex <= oldCount; oldIndex += 1) {
		for (let newIndex = 1; newIndex <= newCount; newIndex += 1) {
			const cell = oldIndex * width + newIndex;
			if (oldLines[oldIndex - 1] === newLines[newIndex - 1]) {
				table[cell] = table[(oldIndex - 1) * width + newIndex - 1]! + 1;
			} else {
				const up = table[(oldIndex - 1) * width + newIndex]!;
				const left = table[oldIndex * width + newIndex - 1]!;
				table[cell] = up >= left ? up : left;
			}
		}
	}

	const ops: DiffOp[] = [];
	let oldIndex = oldCount;
	let newIndex = newCount;
	while (oldIndex > 0 && newIndex > 0) {
		if (oldLines[oldIndex - 1] === newLines[newIndex - 1]) {
			ops.push({ kind: "eq", text: oldLines[oldIndex - 1]! });
			oldIndex -= 1;
			newIndex -= 1;
		} else if (table[(oldIndex - 1) * width + newIndex]! >= table[oldIndex * width + newIndex - 1]!) {
			ops.push({ kind: "del", text: oldLines[oldIndex - 1]! });
			oldIndex -= 1;
		} else {
			ops.push({ kind: "add", text: newLines[newIndex - 1]! });
			newIndex -= 1;
		}
	}
	while (oldIndex > 0) {
		oldIndex -= 1;
		ops.push({ kind: "del", text: oldLines[oldIndex]! });
	}
	while (newIndex > 0) {
		newIndex -= 1;
		ops.push({ kind: "add", text: newLines[newIndex]! });
	}
	return ops.reverse();
}

function buildOps(oldLines: string[], newLines: string[]): DiffOp[] {
	let prefix = 0;
	while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
		prefix += 1;
	}
	let oldEnd = oldLines.length;
	let newEnd = newLines.length;
	while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
		oldEnd -= 1;
		newEnd -= 1;
	}

	const ops: DiffOp[] = [];
	for (let index = 0; index < prefix; index += 1) ops.push({ kind: "eq", text: oldLines[index]! });
	ops.push(...diffMiddle(oldLines.slice(prefix, oldEnd), newLines.slice(prefix, newEnd)));
	for (let index = oldEnd; index < oldLines.length; index += 1) ops.push({ kind: "eq", text: oldLines[index]! });
	return ops;
}

/**
 * Present each contiguous change block as deletions before additions, which
 * is what unified-diff readers (and git) expect for a replaced line.
 */
function orderChangeRuns(ops: DiffOp[]): DiffOp[] {
	const ordered: DiffOp[] = [];
	let index = 0;
	while (index < ops.length) {
		const op = ops[index]!;
		if (op.kind === "eq") {
			ordered.push(op);
			index += 1;
			continue;
		}
		const deletions: DiffOp[] = [];
		const additions: DiffOp[] = [];
		while (index < ops.length && ops[index]!.kind !== "eq") {
			const change = ops[index]!;
			if (change.kind === "del") deletions.push(change);
			else additions.push(change);
			index += 1;
		}
		ordered.push(...deletions, ...additions);
	}
	return ordered;
}

function annotate(ops: DiffOp[]): DiffEntry[] {
	const entries: DiffEntry[] = [];
	let oldLine = 0;
	let newLine = 0;
	for (const op of ops) {
		const entry: DiffEntry = { ...op, oldBefore: oldLine, newBefore: newLine };
		if (op.kind !== "add") {
			entry.oldIndex = oldLine;
			oldLine += 1;
		}
		if (op.kind !== "del") {
			entry.newIndex = newLine;
			newLine += 1;
		}
		entries.push(entry);
	}
	return entries;
}

function formatRange(start: number, count: number): string {
	// Git omits ",1"; a zero-length range keeps its start position.
	return count === 1 ? String(start) : `${start},${count}`;
}

/**
 * Count added and removed lines, without formatting a diff.
 *
 * `buildOps` trims the common prefix and suffix first, so a one-line change to
 * a large file costs one comparison per line rather than a full LCS table.
 */
export function diffStat(before: string, after: string): { added: number; removed: number } {
	if (before === after) return { added: 0, removed: 0 };
	const ops = buildOps(splitDiffLines(before), splitDiffLines(after));
	let added = 0;
	let removed = 0;
	for (const op of ops) {
		if (op.kind === "add") added += 1;
		else if (op.kind === "del") removed += 1;
	}
	return { added, removed };
}

/**
 * Produce a unified diff with `@@` hunks.
 *
 * Returns an empty string when the texts are identical. The header uses
 * `a/<path>` and `b/<path>` labels, matching familiar git output.
 */
export function unifiedDiff(before: string, after: string, filePath: string, context = 3): string {
	if (before === after) return "";
	const oldLines = splitDiffLines(before);
	const newLines = splitDiffLines(after);
	const entries = annotate(orderChangeRuns(buildOps(oldLines, newLines)));
	const fileLabel = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
	const safeContext = Number.isFinite(context) ? Math.max(0, Math.floor(context)) : 0;

	const changes: number[] = [];
	for (let index = 0; index < entries.length; index += 1) {
		if (entries[index]!.kind !== "eq") changes.push(index);
	}
	if (changes.length === 0) {
		// Same lines can still differ when one side is missing the final
		// newline. Git represents that as a removed and re-added last line.
		const oldEnds = before.endsWith("\n");
		const newEnds = after.endsWith("\n");
		if (oldEnds === newEnds || oldLines.length === 0) return "";
		const output = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`];
		output.push(`@@ -${formatRange(1, oldLines.length)} +${formatRange(1, newLines.length)} @@`);
		for (let index = 0; index < oldLines.length - 1; index += 1) output.push(` ${oldLines[index]}`);
		const last = oldLines[oldLines.length - 1]!;
		output.push(`-${last}`);
		if (!oldEnds) output.push("\\ No newline at end of file");
		output.push(`+${last}`);
		if (!newEnds) output.push("\\ No newline at end of file");
		return `${output.join("\n")}\n`;
	}

	// Group nearby changes into one hunk when the unchanged gap is small
	// enough that two context blocks would overlap.
	const groups: Array<{ start: number; end: number }> = [];
	for (const index of changes) {
		const last = groups[groups.length - 1];
		if (last && index - last.end - 1 <= safeContext * 2) last.end = index;
		else groups.push({ start: index, end: index });
	}

	const oldEndsWithNewline = before.endsWith("\n");
	const newEndsWithNewline = after.endsWith("\n");
	const output: string[] = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`];

	for (const group of groups) {
		const start = Math.max(0, group.start - safeContext);
		const end = Math.min(entries.length - 1, group.end + safeContext);
		const slice = entries.slice(start, end + 1);

		let oldCount = 0;
		let newCount = 0;
		for (const entry of slice) {
			if (entry.kind !== "add") oldCount += 1;
			if (entry.kind !== "del") newCount += 1;
		}
		const first = slice[0]!;
		const oldStart = oldCount > 0 ? first.oldBefore + 1 : first.oldBefore;
		const newStart = newCount > 0 ? first.newBefore + 1 : first.newBefore;
		output.push(`@@ -${formatRange(oldStart, oldCount)} +${formatRange(newStart, newCount)} @@`);

		for (const entry of slice) {
			const prefix = entry.kind === "eq" ? " " : entry.kind === "del" ? "-" : "+";
			output.push(`${prefix}${entry.text}`);

			const lastOldLine = entry.oldIndex === oldLines.length - 1;
			const lastNewLine = entry.newIndex === newLines.length - 1;
			if (entry.kind === "eq" && lastOldLine && lastNewLine && (!oldEndsWithNewline || !newEndsWithNewline)) {
				output.push("\\ No newline at end of file");
			} else if (entry.kind === "del" && lastOldLine && !oldEndsWithNewline) {
				output.push("\\ No newline at end of file");
			} else if (entry.kind === "add" && lastNewLine && !newEndsWithNewline) {
				output.push("\\ No newline at end of file");
			}
		}
	}

	return `${output.join("\n")}\n`;
}
