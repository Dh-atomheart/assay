/**
 * Session store: an append-only JSONL tree on disk.
 *
 * Every session is one `.jsonl` file under `~/.assay/sessions` (or a directory
 * the caller supplies). `append` is the only writer; it extends the file and
 * moves the active leaf. `messages` replays the path from a leaf back to the
 * root, applying compaction entries, so the raw history is never destroyed.
 *
 * The store deliberately avoids locking: one process owns a session file at a
 * time. Reading tolerates a torn final line and skips lines that do not parse.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Message, UserMessage } from "../core/types.ts";
import type {
	CompactionEntryData,
	MetaEntryData,
	SessionEntry,
	SessionInfo,
} from "./entries.ts";
import { isSessionEntry, newEntryId } from "./entries.ts";
import { isGoalState, type GoalState } from "../goal/index.ts";

const SESSION_SUFFIX = ".jsonl";
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const MAX_TITLE_LENGTH = 80;

export class SessionStore {
	readonly id: string;
	readonly path: string;

	private readonly known: Map<string, SessionEntry>;
	private readonly ordered: SessionEntry[];
	private leafId: string | null;
	private meta: MetaEntryData;

	private constructor(id: string, path: string, entries: SessionEntry[], leafId: string | null, meta: MetaEntryData) {
		this.id = id;
		this.path = path;
		this.ordered = entries;
		this.known = new Map(entries.map((entry) => [entry.id, entry]));
		this.leafId = leafId;
		this.meta = meta;
	}

	// -------------------------------------------------------------------------
	// Opening
	// -------------------------------------------------------------------------

	/** Create a new, empty session (plus its `meta` entry) for `cwd`. */
	static create(cwd: string, opts?: { dir?: string; id?: string }): SessionStore {
		const dir = resolve(opts?.dir ?? SessionStore.defaultDir());
		const id = opts?.id ?? newSessionId();
		assertSafeId(id);
		mkdirSync(dir, { recursive: true });

		const filePath = join(dir, `${id}${SESSION_SUFFIX}`);
		if (existsSync(filePath)) {
			throw new Error(`Session "${id}" already exists at ${filePath}.`);
		}

		const createdAt = Date.now();
		// The file is created lazily on first append: opening the REPL and
		// leaving without a prompt must not leave an empty session behind.
		return new SessionStore(id, filePath, [], null, { cwd: resolve(cwd), createdAt });
	}

	/** Open an existing session by id. `cwd` is only a fallback when the file has no meta entry. */
	static open(id: string, cwd?: string, opts?: { dir?: string }): SessionStore {
		assertSafeId(id);
		const dir = resolve(opts?.dir ?? SessionStore.defaultDir());
		const filePath = join(dir, `${id}${SESSION_SUFFIX}`);
		const entries = readEntries(filePath);
		if (!existsSync(filePath)) {
			throw new Error(`Session "${id}" not found at ${filePath}.`);
		}

		const metaEntry = entries.find((entry) => entry.type === "meta" && asMetaData(entry.data) !== undefined);
		const recorded = asMetaData(metaEntry?.data);
		const meta: MetaEntryData = {
			cwd: recorded?.cwd ?? resolve(cwd ?? process.cwd()),
			createdAt: recorded?.createdAt ?? statCreatedAt(filePath),
			appVersion: recorded?.appVersion,
		};

		const leafId = entries.length > 0 ? entries[entries.length - 1]!.id : null;
		return new SessionStore(id, filePath, entries, leafId, meta);
	}

	/** List sessions for `cwd` (or all sessions when `cwd` is omitted), newest update first. */
	static list(cwd?: string, opts?: { dir?: string }): SessionInfo[] {
		const dir = resolve(opts?.dir ?? SessionStore.defaultDir());
		if (!existsSync(dir)) return [];

		const wanted = cwd !== undefined ? normalizeCwd(resolve(cwd)) : undefined;
		const infos: SessionInfo[] = [];

		for (const fileName of readdirSync(dir)) {
			if (!fileName.endsWith(SESSION_SUFFIX)) continue;
			const filePath = join(dir, fileName);
			const id = fileName.slice(0, -SESSION_SUFFIX.length);
			let stat;
			try {
				stat = statSync(filePath);
			} catch {
				continue;
			}
			if (!stat.isFile()) continue;

			const entries = readEntries(filePath);
			const metaEntry = entries.find((entry) => entry.type === "meta" && asMetaData(entry.data) !== undefined);
			const recorded = asMetaData(metaEntry?.data);
			const sessionCwd = recorded?.cwd ?? process.cwd();
			if (wanted !== undefined && normalizeCwd(sessionCwd) !== wanted) continue;

			const createdAt = recorded?.createdAt ?? (stat.birthtimeMs || stat.mtimeMs);
			infos.push({
				id,
				cwd: sessionCwd,
				createdAt,
				// Timestamp granularity differs per filesystem; an mtime earlier than
				// the recorded creation time would make a session look edited before
				// it existed and break the ordering invariant.
				updatedAt: Math.max(stat.mtimeMs, createdAt),
				title: deriveTitle(entries, id),
				messageCount: entries.reduce((count, entry) => count + (entry.type === "message" ? 1 : 0), 0),
				path: filePath,
			});
		}

		infos.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id));
		return infos;
	}

	/** The most recently updated session for `cwd`, if any. */
	/**
	 * Delete sessions that never recorded a message: launching the REPL and
	 * quitting again used to leave a file behind for every visit.
	 */
	static pruneEmpty(cwd?: string, opts?: { dir?: string }): number {
		const dir = resolve(opts?.dir ?? SessionStore.defaultDir());
		if (!existsSync(dir)) return 0;
		const wanted = cwd !== undefined ? normalizeCwd(resolve(cwd)) : undefined;
		let removed = 0;
		for (const fileName of readdirSync(dir)) {
			if (!fileName.endsWith(SESSION_SUFFIX)) continue;
			const filePath = join(dir, fileName);
			let entries: SessionEntry[];
			try {
				entries = readEntries(filePath);
			} catch {
				continue;
			}
			if (entries.some((entry) => entry.type === "message")) continue;
			const metaEntry = entries.find((entry) => entry.type === "meta" && asMetaData(entry.data) !== undefined);
			const sessionCwd = asMetaData(metaEntry?.data)?.cwd ?? process.cwd();
			if (wanted !== undefined && normalizeCwd(sessionCwd) !== wanted) continue;
			try {
				unlinkSync(filePath);
				removed += 1;
			} catch {
				// A concurrent writer owns it; leave it for the next pass.
			}
		}
		return removed;
	}

	static latest(cwd?: string, opts?: { dir?: string }): SessionInfo | undefined {
		return SessionStore.list(cwd, opts)[0];
	}

	/**
	 * Default session directory: `$ASSAY_SESSION_DIR`, else `$ASSAY_HOME/sessions`,
	 * else `~/.assay/sessions`. The dedicated variable keeps keys and history
	 * separable — tests can redirect sessions without losing credentials.
	 */
	static defaultDir(): string {
		const explicit = process.env["ASSAY_SESSION_DIR"]?.trim();
		if (explicit) return resolve(explicit);
		const home = process.env["ASSAY_HOME"]?.trim();
		return home ? join(home, "sessions") : join(homedir(), ".assay", "sessions");
	}

	// -------------------------------------------------------------------------
	// Writing
	// -------------------------------------------------------------------------

	/**
	 * Append one entry and advance the leaf. `parentId` defaults to the current
	 * leaf; pass an older id to branch, or `null` to start a second root.
	 */
	append(
		entry: Omit<SessionEntry, "id" | "parentId" | "timestamp"> & { id?: string; parentId?: string | null },
	): SessionEntry {
		this.ensureFile();
		const parentId = entry.parentId === undefined ? this.leafId : entry.parentId;
		if (parentId !== null && !this.known.has(parentId)) {
			throw new Error(`Cannot append to session "${this.id}": parent entry "${parentId}" does not exist.`);
		}

		const id = entry.id ?? this.freshId();
		if (this.known.has(id)) {
			throw new Error(`Cannot append to session "${this.id}": entry id "${id}" already exists.`);
		}

		const full: SessionEntry = {
			id,
			parentId,
			type: entry.type,
			timestamp: Date.now(),
			data: entry.data,
		};

		// One write per line; a crash can at worst leave a torn tail, which
		// `readEntries` ignores.
		appendFileSync(this.path, `${JSON.stringify(full)}\n`, "utf8");

		this.ordered.push(full);
		this.known.set(full.id, full);
		this.leafId = full.id;
		return full;
	}

	/**
	 * Write the meta head before the first real entry.
	 *
	 * `create` no longer touches the disk; a reader always finds cwd and
	 * creation time at the head of an existing file, and a session that never
	 * saw a message never becomes a file.
	 */
	private ensureFile(): void {
		if (existsSync(this.path)) return;
		mkdirSync(dirname(this.path), { recursive: true });
		const meta: SessionEntry = {
			id: this.freshId(),
			parentId: null,
			type: "meta",
			timestamp: this.meta.createdAt,
			data: { cwd: this.meta.cwd, createdAt: this.meta.createdAt },
		};
		appendFileSync(this.path, `${JSON.stringify(meta)}
`, "utf8");
		this.ordered.push(meta);
		this.known.set(meta.id, meta);
		this.leafId = meta.id;
	}

	/** Append a transcript message and return its entry. */
	appendMessage(message: Message): SessionEntry {
		return this.append({ type: "message", data: message });
	}

	/** Record the model in use. */
	setModel(model: string): void {
		this.append({ type: "model", data: { model } });
	}

	/** Persist the session goal snapshot. */
	setGoal(goal: GoalState): void {
		this.append({ type: "goal", data: goal });
	}

	/** Latest persisted goal, if any. */
	goal(): GoalState | undefined {
		for (let index = this.ordered.length - 1; index >= 0; index -= 1) {
			const entry = this.ordered[index]!;
			if (entry.type !== "goal") continue;
			if (isGoalState(entry.data)) return entry.data;
		}
		return undefined;
	}

	/** Record the permission mode in use. */
	setMode(mode: string): void {
		this.append({ type: "mode", data: { mode } });
	}

	/**
	 * Record a human title for the session. Titles live in `meta` entries
	 * because the entry-type vocabulary is deliberately closed.
	 */
	setTitle(title: string): void {
		this.append({ type: "meta", data: { title: title.trim() } });
	}

	/** True when a title was written explicitly (goal, user, or the title model). */
	hasExplicitTitle(): boolean {
		return this.ordered.some((entry) => {
			if (entry.type !== "meta") return false;
			const data = entry.data as { title?: unknown } | null;
			return data !== null && typeof data.title === "string" && data.title.trim().length > 0;
		});
	}

	/** Explicit title, or the first user message; undefined for an empty session. */
	title(): string | undefined {
		for (let index = this.ordered.length - 1; index >= 0; index -= 1) {
			const entry = this.ordered[index]!;
			if (entry.type !== "meta") continue;
			const data = entry.data as { title?: unknown } | null;
			if (data && typeof data.title === "string" && data.title.trim()) return data.title.trim();
		}
		for (const entry of this.ordered) {
			if (entry.type !== "message") continue;
			const message = asMessage(entry.data);
			if (!message || message.role !== "user") continue;
			const text = message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join(" ")
				.replace(/\s+/g, " ")
				.trim();
			if (text) return truncate(text, MAX_TITLE_LENGTH);
		}
		return undefined;
	}

	// -------------------------------------------------------------------------
	// Reading
	// -------------------------------------------------------------------------

	/** Every entry in the file, in write order. */
	load(): SessionEntry[] {
		return [...this.ordered];
	}

	/** Every entry in the file, in write order. */
	entries(): SessionEntry[] {
		return [...this.ordered];
	}

	/**
	 * Rebuild the transcript for the branch ending at `branchId` (default: the
	 * active leaf). Compaction entries replace everything before their
	 * `firstKeptEntryId` with a single user-role summary message.
	 */
	messages(branchId?: string): Message[] {
		const leaf = branchId ?? this.leafId;
		if (leaf === null) return [];

		const path = this.branchEntries(leaf, branchId !== undefined);
		const kept: Array<{ index: number; message: Message }> = [];

		path.forEach((entry, index) => {
			if (entry.type === "message") {
				const message = asMessage(entry.data);
				// A runtime may persist the summary message it injected *after*
				// writing the compaction entry. Replay already synthesizes that
				// message, so keeping the persisted copy would duplicate it.
				if (message && !isCompactionArtifact(message)) kept.push({ index, message });
				return;
			}
			if (entry.type !== "compaction") return;

			const data = asCompactionData(entry.data);
			if (!data) return;

			const boundary = compactionBoundary(path, index, data);
			const tail = kept.filter((item) => item.index >= boundary);
			kept.length = 0;
			kept.push({ index, message: summaryMessage(data.summary, entry.timestamp) }, ...tail);
		});

		return kept.map((item) => item.message);
	}

	/** Fork the branch ending at `atEntryId` (default: the active leaf) into a new session. */
	fork(atEntryId?: string): SessionStore {
		const source = this.branchEntries(atEntryId ?? this.leafId, atEntryId !== undefined);
		const id = newSessionId();
		const dir = dirname(this.path);
		mkdirSync(dir, { recursive: true });
		const filePath = join(dir, `${id}${SESSION_SUFFIX}`);

		// Copy the branch only: the point of a fork is an independent future,
		// not a duplicate of every sibling experiment.
		const copies = source.map((entry) => JSON.parse(JSON.stringify(entry)) as SessionEntry);
		const meta: MetaEntryData = {
			cwd: this.meta.cwd,
			createdAt: Date.now(),
		};
		const metaEntry: SessionEntry = {
			id: newEntryId(),
			parentId: null,
			type: "meta",
			timestamp: meta.createdAt,
			data: meta,
		};
		const lines = [metaEntry, ...copies].map((entry) => JSON.stringify(entry));
		writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

		const all = [metaEntry, ...copies];
		const leaf = all.length > 0 ? all[all.length - 1]!.id : null;
		return new SessionStore(id, filePath, all, leaf, meta);
	}

	// -------------------------------------------------------------------------
	// Internals
	// -------------------------------------------------------------------------

	private branchEntries(leafId: string | null, strict: boolean): SessionEntry[] {
		if (leafId === null) return [];
		const path: SessionEntry[] = [];
		const seen = new Set<string>();
		let current = this.known.get(leafId);
		if (!current) {
			if (strict) throw new Error(`Session "${this.id}" has no entry "${leafId}".`);
			return [];
		}

		while (current && !seen.has(current.id)) {
			seen.add(current.id);
			path.push(current);
			current = current.parentId === null ? undefined : this.known.get(current.parentId);
		}
		path.reverse();
		return path;
	}

	private freshId(): string {
		for (let attempt = 0; attempt < 8; attempt += 1) {
			const id = newEntryId();
			if (!this.known.has(id)) return id;
		}
		throw new Error(`Could not allocate a unique entry id for session "${this.id}".`);
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function newSessionId(): string {
	const now = new Date();
	const pad = (value: number): string => String(value).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(
		now.getMinutes(),
	)}${pad(now.getSeconds())}`;
	return `${stamp}-${randomUUID().slice(0, 6)}`;
}

function assertSafeId(id: string): void {
	if (!SAFE_ID.test(id)) {
		throw new Error(`Invalid session id "${id}": use letters, digits, dot, dash, or underscore.`);
	}
}

function normalizeCwd(cwd: string): string {
	const normalized = resolve(cwd);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function statCreatedAt(filePath: string): number {
	try {
		const stat = statSync(filePath);
		return stat.birthtimeMs || stat.mtimeMs;
	} catch {
		return Date.now();
	}
}

function readEntries(filePath: string): SessionEntry[] {
	if (!existsSync(filePath)) return [];
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return [];
	}

	const entries: SessionEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isSessionEntry(parsed)) entries.push(parsed);
		} catch {
			// A torn or corrupt line is skipped; earlier history stays usable.
		}
	}
	return entries;
}

function asMetaData(value: unknown): MetaEntryData | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const data = value as Record<string, unknown>;
	if (typeof data.cwd !== "string") return undefined;
	return {
		cwd: data.cwd,
		createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
		appVersion: typeof data.appVersion === "string" ? data.appVersion : undefined,
	};
}

function asMessage(value: unknown): Message | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const role = (value as { role?: unknown }).role;
	if (role === "system" || role === "user" || role === "assistant" || role === "tool") {
		return value as Message;
	}
	return undefined;
}

function asCompactionData(value: unknown): CompactionEntryData | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const data = value as Record<string, unknown>;
	if (typeof data.summary !== "string" || data.summary.length === 0) return undefined;
	return {
		summary: data.summary,
		firstKeptEntryId: typeof data.firstKeptEntryId === "string" ? data.firstKeptEntryId : undefined,
		tokensBefore: typeof data.tokensBefore === "number" ? data.tokensBefore : undefined,
		messagesRemoved: typeof data.messagesRemoved === "number" ? data.messagesRemoved : undefined,
		kept: typeof data.kept === "number" ? data.kept : undefined,
	};
}

/**
 * Index of the oldest entry the compaction kept. Prefer the explicit entry id;
 * fall back to counting the last `kept` messages, which is what writers that
 * only know the retained count can record.
 */
function compactionBoundary(path: SessionEntry[], index: number, data: CompactionEntryData): number {
	if (data.firstKeptEntryId) {
		const found = path.findIndex((candidate) => candidate.id === data.firstKeptEntryId);
		if (found >= 0 && found < index) return found;
	}

	if (data.kept !== undefined && data.kept > 0) {
		let remaining = data.kept;
		let cursor = index;
		while (cursor > 0 && remaining > 0) {
			cursor -= 1;
			if (path[cursor]!.type === "message") remaining -= 1;
		}
		return remaining === 0 ? cursor : 0;
	}

	return index;
}

function summaryMessage(summary: string, timestamp: number): UserMessage {
	return {
		role: "user",
		content: [
			{
				type: "text",
				text: `This session is continuing from a compacted transcript. Summary:\n${summary}`,
			},
		],
		timestamp,
		source: "system",
	};
}

/**
 * True for the summary message a runtime injects into the live transcript
 * after appending a compaction entry. Those messages are persisted by some
 * writers even though replay reconstructs them from the entry; dropping them
 * keeps the resumed transcript identical to the live one.
 */
function isCompactionArtifact(message: Message): boolean {
	if (message.role !== "user" || message.source !== "system") return false;
	const text = message.content.find((block) => block.type === "text");
	return (
		text !== undefined &&
		text.type === "text" &&
		/^This session (?:is continuing|continues) from a compacted transcript\b/.test(text.text.trim())
	);
}

function deriveTitle(entries: SessionEntry[], id: string): string {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index]!;
		if (entry.type !== "meta") continue;
		const data = entry.data as { title?: unknown } | null;
		if (data && typeof data.title === "string" && data.title.trim()) return data.title.trim();
	}

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = asMessage(entry.data);
		if (!message || message.role !== "user") continue;
		const text = message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		if (text) return truncate(text, MAX_TITLE_LENGTH);
	}

	return `Session ${id}`;
}

function truncate(value: string, max: number): string {
	return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
