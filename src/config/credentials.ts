/**
 * Stored API keys.
 *
 * Environment variables are the primary source — they are what CI and shell
 * profiles use. This file exists so `/provider` in the TUI can configure a
 * provider without asking the user to edit a shell profile and restart.
 *
 * Stored at `~/.assay/credentials.json`, mode 0600. Plain text, like every
 * other CLI that stores a token; the file is per-user and never committed.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function credentialsPath(): string {
	const home = process.env.ASSAY_HOME ?? path.join(os.homedir(), ".assay");
	return path.join(home, "credentials.json");
}

function readAll(): Record<string, string> {
	const file = credentialsPath();
	if (!existsSync(file)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const result: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value === "string" && value.length > 0) result[key] = value;
		}
		return result;
	} catch {
		return {};
	}
}

function writeAll(entries: Record<string, string>): void {
	const file = credentialsPath();
	mkdirSync(path.dirname(file), { recursive: true });
	const body = `${JSON.stringify(entries, null, 2)}\n`;
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, file);
	try {
		// Windows has no permission bits; this is a no-op there.
		chmodSync(file, 0o600);
	} catch {
		// Best effort: the file is still per-user under the home directory.
	}
}

export function getCredential(providerId: string): string | undefined {
	return readAll()[providerId];
}

export function setCredential(providerId: string, apiKey: string): void {
	const entries = readAll();
	entries[providerId] = apiKey.trim();
	writeAll(entries);
}

export function removeCredential(providerId: string): void {
	const entries = readAll();
	if (!(providerId in entries)) return;
	delete entries[providerId];
	if (Object.keys(entries).length === 0) {
		try {
			unlinkSync(credentialsPath());
		} catch {
			// Nothing to clean up.
		}
		return;
	}
	writeAll(entries);
}

/** Provider ids with a stored key, for `assay providers`. */
export function storedProviders(): string[] {
	return Object.keys(readAll()).sort();
}
