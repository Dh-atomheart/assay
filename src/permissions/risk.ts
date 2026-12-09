/**
 * High-risk assessment for `auto` mode.
 *
 * `auto` delegates judgment to the agent: ordinary writes, installs, deletes
 * inside the workspace, and network calls run without asking. Only actions
 * that can destroy the machine, leak credentials, or rewrite shared history
 * come back to the human. The list is deliberately short — a long one turns
 * `auto` into `default` with extra steps.
 */

import os from "node:os";
import path from "node:path";
import type { PermissionRequest } from "../core/types.ts";

export interface HighRiskFinding {
	reason: string;
}

const BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
	{ pattern: /\brm\b[^\n]*\s(?:\/|~|\$HOME|\/\*)(?:\s|$)/, reason: "deletes the filesystem root or home directory" },
	{ pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/, reason: "formats a filesystem" },
	{ pattern: /\bdd\b[^\n]*\bof=\/dev\//, reason: "writes raw bytes to a device" },
	{ pattern: /\b(?:fdisk|parted|diskpart)\b/, reason: "edits disk partitions" },
	{ pattern: /\bformat\s+[a-z]:/i, reason: "formats a Windows volume" },
	{ pattern: /\b(?:shutdown|reboot|halt|poweroff)\b/, reason: "shuts down the machine" },
	{ pattern: /:\s*\(\s*\)\s*\{[^\n]*\};?\s*:/, reason: "fork bomb" },
	{ pattern: /\b(?:sudo|doas|\bsu\b)\s/, reason: "escalates privileges" },
	{ pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba|z|da)?sh\b/, reason: "pipes a remote script into a shell" },
	{ pattern: /\bgit\s+push\b[^\n]*(?:--force|-f)\b/, reason: "force-pushes shared history" },
	{ pattern: /\bgit\s+reset\s+--hard\b/, reason: "discards uncommitted work" },
	{ pattern: /\bchmod\s+-R\s+777\s+\//, reason: "makes the filesystem world-writable" },
	{ pattern: /\breg\s+delete\b[^\n]*\bHK(?:LM|CR)\b/i, reason: "deletes machine-wide registry keys" },
	{ pattern: /\b(?:del|erase)\s+\/[a-z]*[fsq][a-z]*\s+[a-z]:\\/i, reason: "recursively deletes a Windows drive" },
	{ pattern: /(?:^|\s)>\s*\/(?:etc|usr|bin|sbin|boot|dev)\//, reason: "overwrites a system file" },
	{ pattern: /(?:^|\s)>\s*[a-z]:\\Windows\\/i, reason: "overwrites a system file" },
];

const FILE_TOOLS = new Set(["Write", "Edit"]);

function inside(child: string, parent: string): boolean {
	const relative = path.relative(parent, child);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function sensitiveRoots(): string[] {
	const home = os.homedir();
	const roots = ["/etc", "/usr", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys"];
	if (process.platform === "win32") {
		const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
		roots.push(systemRoot, "C:\\Program Files", "C:\\Program Files (x86)");
	}
	roots.push(path.join(home, ".ssh"), path.join(home, ".aws"), path.join(home, ".gnupg"));
	return roots.map((root) => path.resolve(root));
}

function sensitiveFile(filePath: string, cwd: string): string | undefined {
	const target = path.resolve(cwd, filePath);
	for (const root of sensitiveRoots()) {
		if (inside(target, root)) return root;
	}
	const normalized = target.replace(/\\/g, "/");
	if (normalized.endsWith("/.assay/credentials.json")) return "assay credentials";
	if (/\/\.git\/(?:config|hooks)(?:\/|$)/.test(normalized)) return ".git configuration";
	return undefined;
}

/** Return a finding when this call is too dangerous for `auto` mode. */
export function assessHighRisk(request: PermissionRequest): HighRiskFinding | undefined {
	if (request.tool === "Bash") {
		const command = typeof request.args["command"] === "string" ? request.args["command"] : "";
		for (const rule of BASH_PATTERNS) {
			if (rule.pattern.test(command)) return { reason: rule.reason };
		}
		return undefined;
	}

	if (FILE_TOOLS.has(request.tool)) {
		const raw = request.args["path"] ?? request.args["file_path"];
		if (typeof raw !== "string" || raw.trim() === "") return undefined;
		const hit = sensitiveFile(raw, request.cwd);
		if (hit !== undefined) return { reason: `writes into ${hit}` };
	}

	return undefined;
}
