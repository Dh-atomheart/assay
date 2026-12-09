/**
 * The bottom region of a main-screen terminal UI.
 *
 * Output is append-only: the conversation scrolls up, and a small redrawable
 * block (the prompt) stays pinned at the bottom. Every write goes through here
 * so the block is erased before new output lands and redrawn after it.
 *
 * Three things keep the block from flickering:
 *   - each update is wrapped in synchronized output (DEC 2026) and the cursor
 *     is hidden for its duration, so the terminal applies it atomically;
 *   - a redraw whose frame is byte-identical to the last one is skipped;
 *   - a redraw that changes only some lines rewrites only those lines.
 *
 * The screen owns exactly two pieces of state: how many lines the block takes,
 * and which of those lines the cursor is on. It assumes each block line is
 * truncated to the terminal width by its renderer.
 */

import process from "node:process";
import { visibleWidth } from "./width.ts";

export interface ScreenOptions {
	out?: NodeJS.WriteStream;
	/** Current terminal width; re-evaluated on every draw. */
	width?: () => number;
}

export interface BottomFrame {
	lines: string[];
	/** Where the terminal cursor should rest, relative to the first line. */
	cursor?: { row: number; col: number };
}

export type BottomRenderer = () => BottomFrame;

const ESC = "\x1b[";
const HIDE_CURSOR = `${ESC}?25l`;
const SHOW_CURSOR = `${ESC}?25h`;
const BEGIN_SYNC = `${ESC}?2026h`;
const END_SYNC = `${ESC}?2026l`;
const CLEAR_LINE = `\r${ESC}2K`;

export class Screen {
	private out: NodeJS.WriteStream;
	private widthFn: () => number;
	private render: BottomRenderer | null = null;
	private bottomLines = 0;
	private cursorRow = 0;
	private atLineStart = true;
	private stopped = false;
	/** Last drawn frame, for skipping no-op and partial redraws. */
	private lastFrame: string[] | null = null;
	private lastCursor: { row: number; col: number } | null = null;
	/** Unknown private modes are ignored by terminals that do not support them. */
	private readonly syncEnabled: boolean;

	constructor(options: ScreenOptions = {}) {
		this.out = options.out ?? process.stdout;
		this.widthFn = options.width ?? (() => this.out.columns ?? 80);
		this.syncEnabled = this.out.isTTY === true && process.env.ASSAY_NO_SYNC !== "1";
	}

	get width(): number {
		return Math.max(20, this.widthFn());
	}

	get interactive(): boolean {
		return this.out.isTTY === true;
	}

	/** Whether updates are wrapped in DEC 2026 and can afford fast animation. */
	get synchronized(): boolean {
		return this.syncEnabled;
	}

	/** Attach (or clear, with null) the block that stays at the bottom. */
	attach(render: BottomRenderer | null): void {
		this.begin();
		if (this.bottomLines > 0) this.eraseBottom();
		this.render = render;
		this.lastFrame = null;
		this.drawBottom();
		this.end();
	}

	/**
	 * Write a terminal control sequence directly, without touching the block.
	 * Used for bracketed paste and similar mode switches — these belong to the
	 * terminal (stdout), never to stdin: a read stream is not writable, and on
	 * Windows writing to it raises EPIPE.
	 */
	control(sequence: string): void {
		this.out.write(sequence);
	}

	/** Write output above the bottom block. Text is written verbatim. */
	write(text: string): void {
		if (text.length === 0) return;
		const atomic = this.render !== null;
		if (atomic) this.begin();
		this.eraseBottom();
		if (!this.atLineStart && !text.startsWith("\r")) {
			this.emit("\n");
			this.atLineStart = true;
		}
		this.emit(text);
		this.atLineStart = text.endsWith("\n");
		this.drawBottom();
		if (atomic) this.end();
	}

	writeLine(line = ""): void {
		this.write(`${line}\n`);
	}

	/** Redraw the bottom block, unless the frame has not changed. */
	redraw(): void {
		if (!this.render) return;
		const frame = this.render();
		if (this.sameFrame(frame)) return;

		this.begin();
		// A status tick usually changes one line. Repainting only the changed
		// lines is what makes a ticking clock invisible instead of a flicker.
		if (!this.repaintChanged(frame)) {
			this.eraseBottom();
			this.drawBottom(frame);
		}
		this.end();
	}

	/**
	 * React to a terminal resize.
	 *
	 * The transcript above is never cleared — it is the user's history and the
	 * terminal has already reflowed it. The block itself may have wrapped into a
	 * different number of rows, so its height is recomputed from the frame at
	 * the new width before erasing. Erasing the previous block instead of
	 * abandoning it is what keeps a dragged window from stacking copies.
	 */
	resize(): void {
		if (!this.render) return;
		const frame = this.render();
		const width = this.width;

		this.begin();
		if (this.lastFrame !== null && this.bottomLines > 0) {
			const above = this.visualRows(this.lastFrame.slice(0, this.cursorRow), width);
			if (above > 0) this.emit(`${ESC}${above}A`);
			this.emit(`\r${ESC}0J`);
			this.bottomLines = 0;
			this.cursorRow = 0;
			this.lastFrame = null;
			this.atLineStart = true;
		}
		this.drawBottom(frame);
		this.end();
	}

	/** Visual rows a set of logical lines occupies at `width`, after wrapping. */
	private visualRows(lines: readonly string[], width: number): number {
		const safeWidth = Math.max(1, width);
		let rows = 0;
		for (const line of lines) rows += Math.max(1, Math.ceil(visibleWidth(line) / safeWidth));
		return rows;
	}

	/** Clear the visible screen and redraw the block. */
	clear(): void {
		this.begin();
		this.eraseBottom();
		this.emit(`${ESC}2J${ESC}3J${ESC}H`);
		this.atLineStart = true;
		this.lastFrame = null;
		this.drawBottom();
		this.end();
	}

	/** Move the cursor below the block and forget it. */
	stop(): void {
		this.stopped = true;
		if (this.bottomLines > 0) {
			const down = this.bottomLines - 1 - this.cursorRow;
			if (down > 0) this.emit(`${ESC}${down}B`);
			this.emit("\r\n");
		}
		this.bottomLines = 0;
		this.cursorRow = 0;
		this.render = null;
		this.lastFrame = null;
		this.atLineStart = true;
		this.out.write(SHOW_CURSOR);
	}

	// -- drawing ------------------------------------------------------------

	private drawBottom(frame?: BottomFrame): void {
		if (this.stopped || !this.render) return;
		const resolved = frame ?? this.render();
		const lines = resolved.lines;
		if (lines.length === 0) return;

		this.emit(lines.join("\n"));
		this.bottomLines = lines.length;
		this.atLineStart = false;

		const last = lines.length - 1;
		const row = Math.max(0, Math.min(last, resolved.cursor?.row ?? last));
		const col = Math.max(0, resolved.cursor?.col ?? 0);
		this.cursorRow = row;
		if (row < last) {
			this.emit(`${ESC}${last - row}A\r`);
			if (col > 0) this.emit(`${ESC}${col}C`);
		} else if (col > 0) {
			this.emit(`${ESC}${col}C`);
		}

		this.lastFrame = [...lines];
		this.lastCursor = { row, col };
	}

	/**
	 * Rewrite only the rows that differ. Returns false when the shape changed
	 * and a full repaint is required.
	 */
	private repaintChanged(frame: BottomFrame): boolean {
		const previous = this.lastFrame;
		if (!previous || this.bottomLines !== frame.lines.length || previous.length !== frame.lines.length) return false;

		const changed: number[] = [];
		for (let index = 0; index < frame.lines.length; index += 1) {
			if (previous[index] !== frame.lines[index]) changed.push(index);
		}

		const last = frame.lines.length - 1;
		const targetRow = Math.max(0, Math.min(last, frame.cursor?.row ?? last));
		const targetCol = Math.max(0, frame.cursor?.col ?? 0);

		if (changed.length === 0) {
			this.moveCursorTo(targetRow, targetCol);
			this.cursorRow = targetRow;
			this.lastCursor = { row: targetRow, col: targetCol };
			return true;
		}

		let position = this.cursorRow;
		for (const row of changed) {
			const delta = row - position;
			if (delta > 0) this.emit(`${ESC}${delta}B`);
			else if (delta < 0) this.emit(`${ESC}${-delta}A`);
			this.emit(CLEAR_LINE);
			this.emit(frame.lines[row] ?? "");
			position = row;
		}

		const delta = targetRow - position;
		if (delta > 0) this.emit(`${ESC}${delta}B`);
		else if (delta < 0) this.emit(`${ESC}${-delta}A`);
		this.emit("\r");
		if (targetCol > 0) this.emit(`${ESC}${targetCol}C`);

		this.cursorRow = targetRow;
		this.lastFrame = [...frame.lines];
		this.lastCursor = { row: targetRow, col: targetCol };
		this.atLineStart = false;
		return true;
	}

	private moveCursorTo(row: number, col: number): void {
		const delta = row - this.cursorRow;
		if (delta > 0) this.emit(`${ESC}${delta}B`);
		else if (delta < 0) this.emit(`${ESC}${-delta}A`);
		this.emit("\r");
		if (col > 0) this.emit(`${ESC}${col}C`);
	}

	private sameFrame(next: BottomFrame): boolean {
		if (!this.lastFrame || this.bottomLines === 0) return false;
		const last = this.lastFrame;
		if (last.length !== next.lines.length) return false;
		for (let index = 0; index < last.length; index += 1) {
			if (last[index] !== next.lines[index]) return false;
		}
		const row = next.cursor?.row ?? next.lines.length - 1;
		const col = next.cursor?.col ?? 0;
		return this.lastCursor?.row === row && this.lastCursor?.col === col;
	}

	/** Go from the cursor's row to the block's first row, then clear downward. */
	private eraseBottom(): void {
		if (this.bottomLines === 0) return;
		this.emit(`${this.cursorRow > 0 ? `${ESC}${this.cursorRow}A` : ""}\r${ESC}0J`);
		this.bottomLines = 0;
		this.cursorRow = 0;
		this.atLineStart = true;
		this.lastFrame = null;
	}

	// -- output -------------------------------------------------------------

	/** Hide the cursor and begin an atomic terminal update. */
	private begin(): void {
		if (!this.interactive) return;
		this.emit(HIDE_CURSOR);
		if (this.syncEnabled) this.emit(BEGIN_SYNC);
	}

	/** Finish the atomic update and bring the cursor back. */
	private end(): void {
		if (!this.interactive) return;
		if (this.syncEnabled) this.emit(END_SYNC);
		this.emit(SHOW_CURSOR);
	}

	/**
	 * A bare LF moves down without returning to column 0 on some Windows
	 * terminals, which makes every frame line start one column further right.
	 * Sending CRLF is harmless where the terminal already translates it.
	 */
	private emit(text: string): void {
		if (process.platform === "win32") this.out.write(text.replace(/\r?\n/g, "\r\n"));
		else this.out.write(text);
	}
}
