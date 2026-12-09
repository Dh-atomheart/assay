/**
 * Terminal window title.
 *
 * `Assay` while idle, `Assay | <session title>` once the session has a title.
 * OSC 0 is understood by Windows Terminal, conhost with VT enabled, iTerm2,
 * GNOME Terminal, and kitty; other terminals ignore it harmlessly.
 */

const MAX_TITLE = 80;

/** Pure formatter: sanitize control characters and cap the length. */
export function windowTitleFor(sessionTitle: string | undefined): string {
	const title = (sessionTitle ?? "")
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (title === "") return "Assay";
	const full = `Assay | ${title}`;
	return full.length <= MAX_TITLE ? full : `${full.slice(0, MAX_TITLE - 1)}…`;
}

/** Set the title of the controlling terminal; a no-op when stdout is not a TTY. */
export function setWindowTitle(sessionTitle: string | undefined, out: NodeJS.WriteStream = process.stdout): void {
	if (out.isTTY !== true) return;
	out.write(`\x1b]0;${windowTitleFor(sessionTitle)}\x07`);
}
