/**
 * Permission rule syntax.
 *
 * A rule is deliberately tiny so it can live on one line in a settings file:
 *
 *   Bash                     any bash command
 *   Bash(git status)         exact command
 *   Bash(git diff:*)         command prefix
 *   Bash(npm run *)          command glob
 *   Read(./src/**)           path glob relative to the project cwd
 *   WebFetch(domain:example.com)
 *   Task                     any subagent
 *
 * Parsing never throws: a rule that cannot be understood comes back with a
 * `warning` and simply never matches. That way one typo in settings cannot
 * take the agent down or silently widen permissions.
 */

import { isAbsolute, relative, resolve } from "node:path";
import type { JsonObject, PermissionRequest } from "../core/types.ts";

export type PermissionRuleKind = "exact" | "prefix" | "glob" | "domain" | "any";

export interface PermissionRule {
	tool: string;
	spec?: string;
	kind: PermissionRuleKind;
	/** Set when the source text is malformed. Such a rule never matches. */
	warning?: string;
}

export interface ParsedRules {
	rules: PermissionRule[];
	warnings: string[];
}

const TOOL_NAME = /^(?:\*|[A-Za-z][A-Za-z0-9_]*)$/;
const DOMAIN_PREFIX = "domain:";

export function parseRule(text: string): PermissionRule {
	const source = typeof text === "string" ? text.trim() : "";
	if (source.length === 0) return invalid("Empty permission rule.");

	const open = source.indexOf("(");
	if (open === -1) {
		if (!TOOL_NAME.test(source)) {
			return invalid(`Malformed permission rule "${source}": expected "Tool" or "Tool(spec)".`);
		}
		return { tool: source, kind: "any" };
	}

	if (!source.endsWith(")")) {
		return invalid(`Malformed permission rule "${source}": missing closing ")".`);
	}
	if (open === 0) {
		return invalid(`Malformed permission rule "${source}": missing tool name.`);
	}

	const tool = source.slice(0, open).trim();
	if (!TOOL_NAME.test(tool)) {
		return invalid(`Malformed permission rule "${source}": invalid tool name "${tool}".`);
	}

	const spec = source.slice(open + 1, -1).trim();
	if (spec.length === 0) {
		return invalid(`Malformed permission rule "${source}": empty spec.`);
	}

	if (spec.startsWith(DOMAIN_PREFIX)) {
		const domain = spec.slice(DOMAIN_PREFIX.length).trim();
		if (domain.length === 0) {
			return invalid(`Malformed permission rule "${source}": empty domain.`);
		}
		return { tool, spec: domain, kind: "domain" };
	}

	// "prefix:*" is the documented spelling for a prefix match. Requiring the
	// colon keeps it distinct from a plain glob such as "npm run *".
	if (spec.endsWith(":*")) {
		const prefix = spec.slice(0, -2).trim();
		if (prefix.length === 0) {
			return invalid(`Malformed permission rule "${source}": empty prefix before ":*".`);
		}
		if (prefix.includes("*") || prefix.includes("?")) {
			return invalid(
				`Malformed permission rule "${source}": ":*" prefix cannot itself contain wildcards.`,
			);
		}
		return { tool, spec: prefix, kind: "prefix" };
	}

	if (spec.includes("*") || spec.includes("?")) {
		return { tool, spec, kind: "glob" };
	}
	return { tool, spec, kind: "exact" };
}

export function parseRules(texts: readonly string[]): ParsedRules {
	const rules: PermissionRule[] = [];
	const warnings: string[] = [];
	for (const text of texts) {
		const rule = parseRule(text);
		rules.push(rule);
		if (rule.warning !== undefined) warnings.push(rule.warning);
	}
	return { rules, warnings };
}

export function matchesRule(rule: PermissionRule, request: PermissionRequest): boolean {
	if (rule.warning !== undefined || rule.tool.length === 0) return false;
	if (rule.tool !== "*" && rule.tool !== request.tool) return false;
	if (rule.kind === "any") return true;

	const spec = rule.spec;
	if (spec === undefined || spec.length === 0) return false;

	if (rule.kind === "domain") {
		if (request.tool !== "WebFetch") return false;
		const url = argString(request.args, "url");
		return url !== undefined && domainMatches(spec, url);
	}

	if (request.tool === "Bash") {
		const command = argString(request.args, "command") ?? argString(request.args, "cmd");
		return command !== undefined && matchCommand(rule.kind, spec, command);
	}

	const path = argPath(request.args);
	if (path !== undefined) return matchPath(rule.kind, spec, path, request.cwd);

	const subject = firstStringArg(request.args);
	return subject !== undefined && matchPlain(rule.kind, spec, subject);
}

/**
 * A canonical rule the UI can offer as "always allow" for this request.
 * Bash commands are exact (a prefix rule for `git commit -m ...` would be far
 * too broad); paths are relative to cwd so the rule is portable.
 */
export function ruleForRequest(request: PermissionRequest): string {
	if (request.tool === "Bash") {
		const command = argString(request.args, "command") ?? argString(request.args, "cmd");
		return command === undefined || command.trim().length === 0 ? "Bash" : `Bash(${command.trim()})`;
	}

	if (request.tool === "WebFetch") {
		const url = argString(request.args, "url");
		const host = url === undefined ? undefined : hostnameOf(url);
		if (host !== undefined) return `WebFetch(${DOMAIN_PREFIX}${host})`;
	}

	const path = argPath(request.args);
	if (path !== undefined) {
		const rel = toPosix(relative(request.cwd, resolve(request.cwd, path)));
		if (rel.length === 0 || rel === ".") return `${request.tool}(./)`;
		const display = rel.startsWith("..") ? rel : `./${rel}`;
		return `${request.tool}(${display})`;
	}

	return request.tool;
}

/** Translate a glob into a full-string regexp. Path mode keeps `*` on one segment. */
export function globToRegExp(pattern: string, pathMode: boolean): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern.charAt(i);
		if (ch === "*") {
			if (pattern.charAt(i + 1) === "*") {
				i++;
				// "**/" should also match zero directories: src/**/x → src/x.
				if (pathMode && pattern.charAt(i + 1) === "/") {
					i++;
					out += "(?:.*/)?";
				} else {
					out += ".*";
				}
			} else {
				out += pathMode ? "[^/]*" : ".*";
			}
		} else if (ch === "?") {
			out += pathMode ? "[^/]" : ".";
		} else {
			out += escapeRegExp(ch);
		}
	}
	return new RegExp(`${out}$`);
}

function invalid(warning: string): PermissionRule {
	return { tool: "", kind: "any", warning };
}

function matchCommand(kind: PermissionRuleKind, spec: string, command: string): boolean {
	const candidate = normalizeCommand(command);
	const pattern = normalizeCommand(spec);
	switch (kind) {
		case "exact":
			return candidate === pattern;
		case "prefix":
			return (
				candidate === pattern ||
				(candidate.startsWith(pattern) && /\s/.test(candidate.charAt(pattern.length)))
			);
		case "glob":
			return globToRegExp(pattern, false).test(candidate);
		default:
			return false;
	}
}

function matchPath(kind: PermissionRuleKind, spec: string, path: string, cwd: string): boolean {
	if (kind === "domain" || kind === "any") return false;

	const patternIsAbsolute = isAbsolute(spec);
	const pattern = patternIsAbsolute
		? normalizeAbsolute(spec)
		: stripDotSlash(toPosix(spec));
	const candidate = patternIsAbsolute
		? normalizeAbsolute(resolve(cwd, path))
		: toPosix(relative(cwd, resolve(cwd, path))) || ".";

	// A relative rule is scoped to the project. "./**" must not accidentally
	// match "../secrets" just because "**" matches slashes.
	if (
		!patternIsAbsolute &&
		(candidate === ".." || candidate.startsWith("../") || isAbsolute(candidate))
	) {
		return false;
	}

	switch (kind) {
		case "exact":
			return candidate === pattern;
		case "prefix":
			return (
				candidate === pattern ||
				(candidate.startsWith(pattern) && candidate.charAt(pattern.length) === "/")
			);
		case "glob":
			return globToRegExp(pattern, true).test(candidate);
		default:
			return false;
	}
}

function matchPlain(kind: PermissionRuleKind, spec: string, subject: string): boolean {
	switch (kind) {
		case "exact":
			return subject === spec;
		case "prefix":
			return subject === spec || subject.startsWith(spec);
		case "glob":
			return globToRegExp(spec, false).test(subject);
		default:
			return false;
	}
}

function domainMatches(spec: string, url: string): boolean {
	const host = hostnameOf(url);
	if (host === undefined) return false;
	const domain = spec
		.trim()
		.toLowerCase()
		.replace(/^\.+/, "")
		.replace(/\.+$/, "")
		.replace(/:\d+$/, "");
	if (domain.length === 0) return false;
	return host === domain || host.endsWith(`.${domain}`);
}

function hostnameOf(url: string): string | undefined {
	const trimmed = url.trim();
	if (trimmed.length === 0) return undefined;
	try {
		const parsed = new URL(trimmed);
		const host = parsed.hostname.toLowerCase();
		return host.length > 0 ? host : undefined;
	} catch {
		// URL without a scheme ("example.com/path") still deserves an answer.
		const withoutScheme = trimmed.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "");
		const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? "";
		const host = authority.replace(/^[^@]*@/, "").replace(/:\d+$/, "").toLowerCase();
		return host.length > 0 ? host : undefined;
	}
}

function argString(args: JsonObject, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}

function argPath(args: JsonObject): string | undefined {
	return (
		argString(args, "file_path") ??
		argString(args, "filePath") ??
		argString(args, "path") ??
		argString(args, "notebook_path")
	);
}

function firstStringArg(args: JsonObject): string | undefined {
	for (const key of Object.keys(args)) {
		const value = args[key];
		if (typeof value === "string") return value;
	}
	return undefined;
}

function normalizeCommand(command: string): string {
	return command.trim().replace(/\s+/g, " ");
}

function normalizeAbsolute(path: string): string {
	return toPosix(resolve(path));
}

function stripDotSlash(path: string): string {
	return path.startsWith("./") ? path.slice(2) : path;
}

function toPosix(path: string): string {
	return path.replace(/\\/g, "/");
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
