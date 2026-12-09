/**
 * Project trust.
 *
 * Hooks execute shell commands, so a cloned project must not get to run them
 * just because the user `cd`ed into it. Trust is per project and explicit:
 * either a marker file exists (`assay trust`) or the project's own settings
 * say `"trusted": true`. `"trusted": false` in the local layer overrides a
 * broader `"trusted": true` in the shared layer, mirroring normal layering.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	LOCAL_SETTINGS_FILE_NAME,
	SETTINGS_DIR_NAME,
	SETTINGS_FILE_NAME,
	TRUST_FILE_NAME,
} from "./defaults.ts";

export interface ProjectTrust {
	trusted: boolean;
	reason: string;
}

export function projectTrust(cwd: string): ProjectTrust {
	const dir = join(cwd, SETTINGS_DIR_NAME);
	const marker = join(dir, TRUST_FILE_NAME);

	if (existsSync(marker)) {
		return { trusted: true, reason: `Project is trusted (${marker} exists).` };
	}

	// Local layer first: an explicit false there overrides the shared file.
	for (const file of [
		join(dir, LOCAL_SETTINGS_FILE_NAME),
		join(dir, SETTINGS_FILE_NAME),
	]) {
		const value = readTrustedFlag(file);
		if (value === true) {
			return { trusted: true, reason: `Project is trusted by ${file}.` };
		}
		if (value === false) {
			return {
				trusted: false,
				reason: `Project is explicitly untrusted by ${file}. Run "assay trust" to enable hooks.`,
			};
		}
	}

	// A project that ships hooks in its shared settings is asking to execute
	// code on clone, so it must be trusted explicitly. Anything else is the
	// user's own working copy: trusted by default, because this is a local
	// coding agent and per-directory prompts for a repo with no hooks is just
	// friction.
	const shared = join(dir, SETTINGS_FILE_NAME);
	const sharedState = sharedSettingsState(shared);
	if (sharedState === "hooks") {
		return {
			trusted: false,
			reason: `${shared} defines hooks. Run "assay trust" to allow this project to execute them.`,
		};
	}
	if (sharedState === "unknown") {
		return {
			trusted: false,
			reason: `${shared} could not be parsed, so project hooks stay disabled. Run "assay trust" to allow them.`,
		};
	}

	return { trusted: true, reason: "No project hooks configured; trusted by default." };
}

function sharedSettingsState(file: string): "hooks" | "unknown" | "none" {
	if (!existsSync(file)) return "none";
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return "unknown";
		const hooks = (parsed as Record<string, unknown>)["hooks"];
		return typeof hooks === "object" && hooks !== null && Object.keys(hooks).length > 0 ? "hooks" : "none";
	} catch {
		return "unknown";
	}
}

export function trustProject(cwd: string): void {
	const dir = join(cwd, SETTINGS_DIR_NAME);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, TRUST_FILE_NAME),
		`${JSON.stringify({ trusted: true, trustedAt: new Date().toISOString() }, null, 2)}\n`,
		"utf8",
	);
}

function readTrustedFlag(file: string): boolean | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return undefined;
		}
		const value = (parsed as Record<string, unknown>)["trusted"];
		return typeof value === "boolean" ? value : undefined;
	} catch {
		// A malformed settings file is reported by loadSettings; trust simply
		// remains unresolved rather than guessing.
		return undefined;
	}
}
