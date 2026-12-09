/**
 * Layered settings.
 *
 * Layer order (later wins):
 *   ~/.assay/settings.json
 *   <cwd>/.assay/settings.json
 *   <cwd>/.assay/settings.local.json
 *   ASSAY_* environment overrides
 *
 * Objects merge key by key; arrays replace wholesale. That is the least
 * surprising rule for permission lists: a project that says
 * `"deny": ["Bash(rm:*)"]` means exactly that deny list, not "the home list
 * plus one". A malformed file is reported and skipped; it never wipes the
 * layers that already loaded.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizePermissionMode, type HookEvent, type PermissionMode } from "../core/types.ts";
import { HOOK_EVENTS, type HookConfig, type HooksConfig } from "../hooks/engine.ts";
import {
	LOCAL_SETTINGS_FILE_NAME,
	SETTINGS_DIR_NAME,
	SETTINGS_FILE_NAME,
} from "./defaults.ts";

export interface AssaySettings {
	model?: string;
	permissions?: {
		mode?: PermissionMode;
		allow?: string[];
		deny?: string[];
		ask?: string[];
	};
	hooks?: HooksConfig;
	context?: {
		compactAt?: number;
		maxTokens?: number;
	};
	ui?: {
		theme?: "auto" | "dark" | "light" | "none";
		showCost?: boolean;
		showThinking?: boolean;
		/** Tool verbosity in the transcript: full, summary or turn. */
		toolDisplay?: "full" | "summary" | "turn";
		/** `always` ignores NO_COLOR; `never` turns colour off regardless. */
		color?: "auto" | "always" | "never";
	};
	env?: Record<string, string>;
	/** Project trust flag; see projectTrust(). */
	trusted?: boolean;
}

export interface LoadedSettings {
	settings: AssaySettings;
	sources: string[];
	warnings: string[];
}

type JsonRecord = Record<string, unknown>;

type PermissionsSettings = NonNullable<AssaySettings["permissions"]>;
type ContextSettings = NonNullable<AssaySettings["context"]>;
type UiSettings = NonNullable<AssaySettings["ui"]>;

const TOP_LEVEL_KEYS = new Set([
	"model",
	"permissions",
	"hooks",
	"context",
	"ui",
	"env",
	"trusted",
]);
const PERMISSION_KEYS = new Set(["mode", "allow", "deny", "ask"]);
const CONTEXT_KEYS = new Set(["compactAt", "maxTokens"]);
const UI_KEYS = new Set(["theme", "showCost", "showThinking", "toolDisplay", "color"]);
const HOOK_KEYS = new Set(["matcher", "command", "timeoutMs"]);
const HOOK_EVENT_NAMES = new Set<string>(HOOK_EVENTS);
const PERMISSION_MODES = ["default", "acceptEdits", "review", "auto", "plan", "bypass"];
const THEMES = new Set<string>(["auto", "dark", "light", "none"]);

export function loadSettings(cwd: string): LoadedSettings {
	const warnings: string[] = [];
	const sources: string[] = [];
	const projectDir = join(resolve(cwd), SETTINGS_DIR_NAME);
	const candidates = [
		join(homeDir(), SETTINGS_DIR_NAME, SETTINGS_FILE_NAME),
		join(projectDir, SETTINGS_FILE_NAME),
		join(projectDir, LOCAL_SETTINGS_FILE_NAME),
	];

	let settings: AssaySettings = {};
	const seen = new Set<string>();
	for (const file of candidates) {
		const key = resolve(file);
		if (seen.has(key)) continue;
		seen.add(key);

		const layer = readLayer(key, warnings);
		if (layer === undefined) continue;
		sources.push(key);
		settings = mergeSettings(settings, layer);
	}

	settings = applyEnvironment(settings, warnings);
	return { settings, sources, warnings };
}

export function mergeSettings(base: AssaySettings, next: AssaySettings): AssaySettings {
	const merged: AssaySettings = { ...base };

	if (next.model !== undefined) merged.model = next.model;
	if (next.trusted !== undefined) merged.trusted = next.trusted;
	if (next.permissions !== undefined) {
		merged.permissions = { ...base.permissions, ...next.permissions };
	}
	if (next.context !== undefined) {
		merged.context = { ...base.context, ...next.context };
	}
	if (next.ui !== undefined) {
		merged.ui = { ...base.ui, ...next.ui };
	}
	if (next.env !== undefined) {
		merged.env = { ...base.env, ...next.env };
	}
	// Per-event replacement: adding a PostToolUse hook in a project replaces the
	// home PostToolUse list rather than silently accumulating commands.
	if (next.hooks !== undefined) {
		merged.hooks = { ...base.hooks, ...next.hooks };
	}

	return merged;
}

/** Path of the user-level settings file (`~/.assay/settings.json`). */
export function globalSettingsPath(): string {
	return join(homeDir(), SETTINGS_DIR_NAME, SETTINGS_FILE_NAME);
}

/** Write a settings layer at an arbitrary path, preserving keys it does not know. */
export function saveSettingsFile(file: string, patch: Partial<AssaySettings>): void {
	// Merge into the raw object so keys written by a newer version of assay
	// survive a settings change made by an older one.
	const merged = mergeRaw(readRawLayer(file), patch as unknown as JsonRecord);
	const body = `${JSON.stringify(merged, null, 2)}\n`;

	mkdirSync(dirname(file), { recursive: true });
	// Write beside the target and rename, so a crash cannot leave a half file.
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, body, "utf8");
	renameSync(temporary, file);
}

export function saveLocalSettings(cwd: string, patch: Partial<AssaySettings>): void {
	saveSettingsFile(join(resolve(cwd), SETTINGS_DIR_NAME, LOCAL_SETTINGS_FILE_NAME), patch);
}

function readRawLayer(file: string): JsonRecord {
	if (!existsSync(file)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function mergeRaw(base: JsonRecord, patch: JsonRecord): JsonRecord {
	const merged: JsonRecord = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		const previous = merged[key];
		merged[key] =
			isRecord(value) && isRecord(previous) ? { ...previous, ...value } : value;
	}
	return merged;
}

function readLayer(file: string, warnings: string[]): AssaySettings | undefined {
	if (!existsSync(file)) return undefined;

	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		warnings.push(`${file}: cannot read settings (${messageOf(error)}); skipping this layer.`);
		return undefined;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		warnings.push(
			`${file}: invalid JSON (${messageOf(error)}); skipping this layer and keeping earlier settings.`,
		);
		return undefined;
	}

	if (!isRecord(parsed)) {
		warnings.push(`${file}: settings must be a JSON object; skipping this layer.`);
		return undefined;
	}

	return sanitizeSettings(parsed, file, warnings);
}

function sanitizeSettings(
	value: JsonRecord,
	source: string,
	warnings: string[],
): AssaySettings {
	const settings: AssaySettings = {};
	warnUnknownKeys(value, "", TOP_LEVEL_KEYS, source, warnings);

	if ("model" in value) {
		if (typeof value["model"] === "string" && value["model"].trim().length > 0) {
			settings.model = value["model"].trim();
		} else {
			warnings.push(`${source}: "model" must be a non-empty string (ignored).`);
		}
	}

	if ("trusted" in value) {
		if (typeof value["trusted"] === "boolean") settings.trusted = value["trusted"];
		else warnings.push(`${source}: "trusted" must be a boolean (ignored).`);
	}

	if ("permissions" in value) {
		settings.permissions = sanitizePermissions(value["permissions"], source, warnings);
	}

	if ("hooks" in value) {
		settings.hooks = sanitizeHooks(value["hooks"], source, warnings);
	}

	if ("context" in value) {
		settings.context = sanitizeContext(value["context"], source, warnings);
	}

	if ("ui" in value) {
		settings.ui = sanitizeUi(value["ui"], source, warnings);
	}

	if ("env" in value) {
		settings.env = sanitizeEnv(value["env"], source, warnings);
	}

	return settings;
}

function sanitizePermissions(
	value: unknown,
	source: string,
	warnings: string[],
): PermissionsSettings {
	if (!isRecord(value)) {
		warnings.push(`${source}: "permissions" must be an object (ignored).`);
		return {};
	}
	warnUnknownKeys(value, "permissions.", PERMISSION_KEYS, source, warnings);

	const permissions: PermissionsSettings = {};
	if ("mode" in value) {
		const mode = value["mode"];
		const normalized = typeof mode === "string" ? normalizePermissionMode(mode) : undefined;
		if (normalized !== undefined) {
			permissions.mode = normalized;
		} else {
			warnings.push(
				`${source}: permissions.mode must be one of ${PERMISSION_MODES.join(", ")} (ignored).`,
			);
		}
	}
	for (const key of ["allow", "deny", "ask"] as const) {
		if (!(key in value)) continue;
		const list = sanitizeStringArray(value[key], `permissions.${key}`, source, warnings);
		if (list !== undefined) permissions[key] = list;
	}
	return permissions;
}

function sanitizeHooks(value: unknown, source: string, warnings: string[]): HooksConfig {
	if (!isRecord(value)) {
		warnings.push(`${source}: "hooks" must be an object (ignored).`);
		return {};
	}

	const hooks: HooksConfig = {};
	for (const [eventName, list] of Object.entries(value)) {
		if (!HOOK_EVENT_NAMES.has(eventName)) {
			warnings.push(`${source}: unknown hook event "${eventName}" (ignored).`);
			continue;
		}
		if (!Array.isArray(list)) {
			warnings.push(`${source}: hooks.${eventName} must be an array (ignored).`);
			continue;
		}

		const entries: HookConfig[] = [];
		for (let index = 0; index < list.length; index++) {
			const entry: unknown = list[index];
			const path = `hooks.${eventName}[${index}]`;
			if (!isRecord(entry)) {
				warnings.push(`${source}: ${path} must be an object (ignored).`);
				continue;
			}
			warnUnknownKeys(entry, `${path}.`, HOOK_KEYS, source, warnings);

			const command = entry["command"];
			if (typeof command !== "string" || command.trim().length === 0) {
				warnings.push(`${source}: ${path}.command must be a non-empty string (ignored).`);
				continue;
			}

			const hook: HookConfig = { command };
			const matcher = entry["matcher"];
			if (matcher !== undefined) {
				if (typeof matcher === "string") hook.matcher = matcher;
				else warnings.push(`${source}: ${path}.matcher must be a string (ignored).`);
			}
			const timeoutMs = entry["timeoutMs"];
			if (timeoutMs !== undefined) {
				if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
					hook.timeoutMs = Math.floor(timeoutMs);
				} else {
					warnings.push(`${source}: ${path}.timeoutMs must be a positive number (ignored).`);
				}
			}
			entries.push(hook);
		}
		// An explicit empty array disables an event; a list whose entries were
		// all invalid must not silently disable a hook inherited from a lower
		// layer, so leave the event absent from this layer.
		if (entries.length === 0 && list.length > 0) continue;
		hooks[eventName as HookEvent] = entries;
	}
	return hooks;
}

function sanitizeContext(
	value: unknown,
	source: string,
	warnings: string[],
): ContextSettings {
	if (!isRecord(value)) {
		warnings.push(`${source}: "context" must be an object (ignored).`);
		return {};
	}
	warnUnknownKeys(value, "context.", CONTEXT_KEYS, source, warnings);

	const context: ContextSettings = {};
	if ("compactAt" in value) {
		const compactAt = value["compactAt"];
		if (typeof compactAt === "number" && Number.isFinite(compactAt) && compactAt > 0 && compactAt <= 1) {
			context.compactAt = compactAt;
		} else {
			warnings.push(`${source}: context.compactAt must be a number in (0, 1] (ignored).`);
		}
	}
	if ("maxTokens" in value) {
		const maxTokens = value["maxTokens"];
		if (
			typeof maxTokens === "number" &&
			Number.isFinite(maxTokens) &&
			maxTokens > 0 &&
			Number.isInteger(maxTokens)
		) {
			context.maxTokens = maxTokens;
		} else {
			warnings.push(`${source}: context.maxTokens must be a positive integer (ignored).`);
		}
	}
	return context;
}

function sanitizeUi(value: unknown, source: string, warnings: string[]): UiSettings {
	if (!isRecord(value)) {
		warnings.push(`${source}: "ui" must be an object (ignored).`);
		return {};
	}
	warnUnknownKeys(value, "ui.", UI_KEYS, source, warnings);

	const ui: UiSettings = {};
	if ("theme" in value) {
		const theme = value["theme"];
		if (typeof theme === "string" && THEMES.has(theme)) {
			ui.theme = theme as UiSettings["theme"];
		} else {
			warnings.push(`${source}: ui.theme must be one of auto, dark, light, none (ignored).`);
		}
	}
	if ("color" in value) {
		const mode = value["color"];
		if (mode === "auto" || mode === "always" || mode === "never") ui.color = mode;
		else warnings.push(`${source}: ui.color must be auto, always or never (ignored).`);
	}
	if ("toolDisplay" in value) {
		const mode = value["toolDisplay"];
		if (mode === "full" || mode === "summary" || mode === "turn") ui.toolDisplay = mode;
		else warnings.push(`${source}: ui.toolDisplay must be full, summary or turn (ignored).`);
	}
	for (const key of ["showCost", "showThinking"] as const) {
		if (!(key in value)) continue;
		const flag = value[key];
		if (typeof flag === "boolean") ui[key] = flag;
		else warnings.push(`${source}: ui.${key} must be a boolean (ignored).`);
	}
	return ui;
}

function sanitizeEnv(
	value: unknown,
	source: string,
	warnings: string[],
): Record<string, string> {
	if (!isRecord(value)) {
		warnings.push(`${source}: "env" must be an object (ignored).`);
		return {};
	}

	const env: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (key.trim().length === 0) {
			warnings.push(`${source}: env contains an empty key (ignored).`);
			continue;
		}
		if (typeof entry === "string") env[key] = entry;
		else warnings.push(`${source}: env.${key} must be a string (ignored).`);
	}
	return env;
}

function sanitizeStringArray(
	value: unknown,
	path: string,
	source: string,
	warnings: string[],
): string[] | undefined {
	if (!Array.isArray(value)) {
		warnings.push(`${source}: ${path} must be an array of strings (ignored).`);
		return undefined;
	}
	const result: string[] = [];
	for (let index = 0; index < value.length; index++) {
		const entry: unknown = value[index];
		if (typeof entry !== "string") {
			warnings.push(`${source}: ${path}[${index}] must be a string (ignored).`);
			continue;
		}
		const trimmed = entry.trim();
		if (trimmed.length === 0) {
			warnings.push(`${source}: ${path}[${index}] is empty (ignored).`);
			continue;
		}
		result.push(trimmed);
	}
	return result;
}

function applyEnvironment(settings: AssaySettings, warnings: string[]): AssaySettings {
	let next = settings;

	const model = process.env["ASSAY_MODEL"];
	if (model !== undefined && model.trim().length > 0) {
		next = { ...next, model: model.trim() };
	}

	const mode = process.env["ASSAY_PERMISSION_MODE"];
	if (mode !== undefined && mode.trim().length > 0) {
		const trimmed = mode.trim();
		const normalized = normalizePermissionMode(trimmed);
		if (normalized !== undefined) {
			next = {
				...next,
				permissions: { ...next.permissions, mode: normalized },
			};
		} else {
			warnings.push(
				`ASSAY_PERMISSION_MODE="${trimmed}" is not a valid mode; ignoring. Valid modes: ${PERMISSION_MODES.join(", ")}.`,
			);
		}
	}

	const theme = process.env["ASSAY_THEME"];
	if (theme !== undefined && theme.trim().length > 0) {
		const trimmed = theme.trim();
		if (THEMES.has(trimmed)) {
			next = { ...next, ui: { ...next.ui, theme: trimmed as UiSettings["theme"] } };
		} else {
			warnings.push(
				`ASSAY_THEME="${trimmed}" is not a valid theme; ignoring. Valid themes: auto, dark, light, none.`,
			);
		}
	}

	return next;
}

function warnUnknownKeys(
	value: JsonRecord,
	prefix: string,
	known: ReadonlySet<string>,
	source: string,
	warnings: string[],
): void {
	for (const key of Object.keys(value)) {
		if (known.has(key)) continue;
		warnings.push(`${source}: unknown setting "${prefix}${key}" (ignored).`);
	}
}

function homeDir(): string {
	const override = process.env["ASSAY_HOME"];
	if (override !== undefined && override.trim().length > 0) return override.trim();
	return homedir();
}

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
