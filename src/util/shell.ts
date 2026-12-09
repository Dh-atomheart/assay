import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export interface Shell {
	command: string;
	/** Arguments the command needs before the user's command string. */
	args: string[];
	label: string;
}

/**
 * Which shell tools should use.
 *
 * On Windows we want a real POSIX shell, because the model writes POSIX
 * commands. `C:\Windows\System32\bash.exe` is **not** Git Bash — it is the WSL
 * launcher, which starts a Linux filesystem where `D:\repo` does not exist and
 * cannot run `cmd`. Preferring the first `bash.exe` on PATH used to pick WSL and
 * break every command, so Git Bash is located explicitly and WSL is skipped.
 */
export function detectShell(): Shell {
	const override = process.env.ASSAY_SHELL?.trim();
	if (override) return { command: override, args: ["-lc"], label: path.basename(override) };

	if (process.platform === "win32") {
		const bash = findGitBash();
		if (bash !== undefined) return { command: bash, args: ["-lc"], label: "bash" };
		// Nothing POSIX-like: cmd.exe at least runs, with cmd's quoting rules.
		const comspec = process.env.COMSPEC?.trim() || "cmd.exe";
		return { command: comspec, args: ["/d", "/s", "/c"], label: "cmd" };
	}

	const shell = process.env.SHELL?.trim() || "/bin/bash";
	return { command: shell, args: ["-lc"], label: path.basename(shell) };
}

/**
 * Locate Git Bash without trusting PATH order.
 *
 * The launcher in System32 is WSL and is rejected by name. A git.exe on PATH is
 * enough to derive its sibling `bin/bash.exe`, which covers installs in
 * non-standard roots such as `D:\Git`.
 */
export function findGitBash(): string | undefined {
	const seen = new Set<string>();
	const usable = (candidate: string | undefined): string | undefined => {
		if (candidate === undefined || candidate.trim().length === 0) return undefined;
		const normalized = path.normalize(candidate);
		if (seen.has(normalized.toLowerCase())) return undefined;
		seen.add(normalized.toLowerCase());
		if (/[\\/](system32|windowsapps)[\\/]/i.test(normalized)) return undefined;
		try {
			return existsSync(normalized) ? normalized : undefined;
		} catch {
			return undefined;
		}
	};

	const explicit = [
		process.env.ASSAY_GIT_BASH,
		"D:\\Git\\bin\\bash.exe",
		"C:\\Program Files\\Git\\bin\\bash.exe",
		"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
		path.join(os.homedir(), "AppData", "Local", "Programs", "Git", "bin", "bash.exe"),
	];
	for (const candidate of explicit) {
		const hit = usable(candidate);
		if (hit !== undefined) return hit;
	}

	const entries = (process.env.PATH ?? "").split(path.delimiter).filter((entry) => entry.trim().length > 0);
	for (const dir of entries) {
		const hit = usable(path.join(dir, "bash.exe"));
		if (hit !== undefined) return hit;
	}

	for (const dir of entries) {
		const git = usable(path.join(dir, "git.exe"));
		if (git === undefined) continue;
		const hit = usable(path.join(path.dirname(git), "..", "bin", "bash.exe"));
		if (hit !== undefined) return hit;
	}

	return undefined;
}

/** True when a POSIX-ish shell is likely to exist at the detected path. */
export function shellLikelyAvailable(command: string): boolean {
	if (command.includes("\\") || command.includes("/")) return existsSync(command);
	return true;
}
