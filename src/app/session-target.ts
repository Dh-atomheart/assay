/**
 * Turn `--resume` / `--continue` into a session to open.
 *
 * Shared by the REPL and print mode: the two entry points used to disagree, so
 * `assay --continue` resumed in the TUI but silently started a new session in
 * print mode.
 */

import type { CliArgs } from "./args.ts";
import { SessionStore } from "../session/index.ts";

export interface SessionTargetOptions {
	/** Where "no session" warnings go; print mode sends them to stderr. */
	warn?: (text: string) => void;
}

export function resolveSessionTarget(args: CliArgs, opts: SessionTargetOptions = {}): SessionStore | undefined {
	const warn = opts.warn ?? ((text: string) => process.stderr.write(`${text}\n`));

	if (args.resume !== undefined) {
		const id = args.resume === "latest" ? SessionStore.latest(args.cwd)?.id : args.resume;
		if (id === undefined) {
			warn("No session to resume in this directory; starting a new one.");
			return undefined;
		}
		try {
			return SessionStore.open(id, args.cwd);
		} catch {
			warn(`Session ${id} could not be opened; starting a new one.`);
			return undefined;
		}
	}

	if (args.continueSession) {
		const latest = SessionStore.latest(args.cwd);
		if (latest !== undefined) return SessionStore.open(latest.id, args.cwd);
		warn("No session to continue in this directory; starting a new one.");
	}
	return undefined;
}
