/**
 * Path handling for the tools: resolving model-supplied paths, proving a
 * target stays inside a root, rendering short display paths, and matching
 * the glob syntax shared by Glob and Grep.
 *
 * Windows is the first-class case: both separators are accepted, drive
 * letters and case differences do not split the same file into two paths,
 * and containment never relies on POSIX permissions.
 */

import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** True on platforms whose filesystems are normally case-insensitive. */
export function isCaseInsensitivePlatform(platform: NodeJS.Platform = process.platform): boolean {
	return platform === "win32" || platform === "darwin";
}

function stripQuotes(value: string): string {
	if (value.length >= 2) {
		const first = value[0];
		const last = value[value.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) return value.slice(1, -1);
	}
	return value;
}

/**
 * Resolve a tool-supplied path against the working directory.
 *
 * Accepts absolute paths, `/`-separated paths on Windows, `@`-prefixed file
 * references, `~` for the home directory, and paths wrapped in quotes.
 */
export function resolvePath(cwd: string, input: string): string {
	let value = stripQuotes(input.trim());
	if (value.startsWith("@")) value = value.slice(1);
	if (value === "~") {
		value = homedir();
	} else if (value.startsWith("~/") || value.startsWith("~\\")) {
		value = join(homedir(), value.slice(2));
	}
	return resolve(cwd, value);
}

/**
 * Fold case the way the platform's filesystem does. Node's `path.relative`
 * compares segment case literally, so `C:\Foo` and `c:\foo` would look like
 * different trees; tools need the filesystem's answer, not the string's.
 */
function foldCase(value: string): string {
	return isCaseInsensitivePlatform() ? value.toLowerCase() : value;
}

function isRelativeInside(rel: string): boolean {
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True when `target` is the same path as, or nested under, `cwd`. */
export function isInside(cwd: string, target: string): boolean {
	const rel = relative(foldCase(resolve(cwd)), foldCase(resolve(target)));
	if (rel === "") return true;
	return isRelativeInside(rel);
}

/**
 * Throw when a resolved target escapes the working directory. Used by the
 * permission layer and by tools that must not write outside the project.
 */
export function assertInside(cwd: string, target: string): void {
	if (isInside(cwd, target)) return;
	throw new Error(
		`Path "${displayPath(cwd, target)}" is outside the working directory "${cwd}". ` +
			"Choose a path inside the project root, or ask the user for permission to work outside it.",
	);
}

/**
 * Shortest readable rendering of a path: relative to `cwd` when inside it,
 * absolute otherwise, always with forward slashes.
 */
export function displayPath(cwd: string, target: string): string {
	const root = resolve(cwd);
	const absolute = resolve(target);
	if (!isInside(root, absolute)) return absolute.split(sep).join("/");
	if (foldCase(root) === foldCase(absolute)) return ".";

	const rel = relative(root, absolute);
	if (isRelativeInside(rel)) return rel.split(sep).join("/");

	// Same location, different letter case: `relative` cannot see the shared
	// prefix. Drop the root's segments from the absolute path instead.
	const depth = root.split(sep).filter((part) => part.length > 0).length;
	return absolute
		.split(sep)
		.filter((part) => part.length > 0)
		.slice(depth)
		.join("/");
}

// ---------------------------------------------------------------------------
// Glob matching
// ---------------------------------------------------------------------------

function escapeRegExpChar(char: string): string {
	return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

function findClosingBrace(pattern: string, openIndex: number): number {
	let depth = 0;
	for (let index = openIndex; index < pattern.length; index += 1) {
		const char = pattern[index];
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return -1;
}

function splitAlternatives(source: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < source.length; index += 1) {
		const char = source[index];
		if (char === "{") depth += 1;
		else if (char === "}") depth -= 1;
		else if (char === "," && depth === 0) {
			parts.push(source.slice(start, index));
			start = index + 1;
		}
	}
	parts.push(source.slice(start));
	return parts;
}

/** Translate one glob pattern (no anchors) into a regular expression body. */
function translateGlob(pattern: string): string {
	let result = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index]!;
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				index += 1;
				if (pattern[index + 1] === "/") {
					index += 1;
					// `**/` also matches zero directories, so `**/*.ts` finds root files.
					result += "(?:[^/]+/)*";
				} else {
					result += ".*";
				}
			} else {
				result += "[^/]*";
			}
		} else if (char === "?") {
			result += "[^/]";
		} else if (char === "{") {
			const close = findClosingBrace(pattern, index);
			if (close === -1) {
				result += "\\{";
			} else {
				const alternatives = splitAlternatives(pattern.slice(index + 1, close));
				result += `(?:${alternatives.map((part) => translateGlob(part)).join("|")})`;
				index = close;
			}
		} else {
			result += escapeRegExpChar(char);
		}
	}
	return result;
}

/** Compile a glob (`*`, `?`, `**`, `{a,b}`) into an anchored RegExp. */
export function globToRegExp(pattern: string, caseInsensitive = false): RegExp {
	const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	return new RegExp(`^${translateGlob(normalized)}$`, caseInsensitive ? "i" : "");
}

/**
 * Match a path against a glob. Patterns without a slash match the base name,
 * so `*.ts` behaves like `**\/*.ts` for callers that do not care about depth.
 */
export function matchesGlob(
	filePath: string,
	pattern: string,
	caseInsensitive: boolean = isCaseInsensitivePlatform(),
): boolean {
	const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
	const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	const candidate = normalizedPattern.includes("/")
		? normalizedPath
		: normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
	return globToRegExp(normalizedPattern, caseInsensitive).test(candidate);
}
