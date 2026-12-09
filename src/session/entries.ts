/**
 * Session entry protocol.
 *
 * A session is an append-only JSONL tree. Every line is one immutable entry;
 * the tree shape is carried by `parentId`. The entry `type` says how `data`
 * is interpreted, and only two types affect the model transcript: `message`
 * (a whole `Message`) and `compaction` (a summary plus the first message entry
 * that survived compaction).
 *
 * New entry ids are short and random; they are opaque, never ordered by value.
 */

import { randomUUID } from "node:crypto";
import type { Message } from "../core/types.ts";

export type EntryType = "message" | "compaction" | "model" | "mode" | "todo" | "goal" | "meta";

export interface SessionEntry {
	id: string;
	parentId: string | null;
	type: EntryType;
	timestamp: number;
	data: unknown;
}

export interface SessionInfo {
	id: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	title: string;
	messageCount: number;
	path: string;
}

/** Payload of the first `meta` entry written by `SessionStore.create`. */
export interface MetaEntryData {
	cwd: string;
	createdAt: number;
	appVersion?: string;
}

/**
 * Payload of a `compaction` entry. `firstKeptEntryId` names the oldest entry
 * on the branch that survived compaction; everything before it is represented
 * by `summary` alone. It is absent when no earlier message was kept.
 */
export interface CompactionEntryData {
	summary: string;
	firstKeptEntryId?: string;
	/** Estimated context size before compaction, for diagnostics. */
	tokensBefore?: number;
	/** Number of transcript messages replaced by the summary. */
	messagesRemoved?: number;
	/**
	 * Number of messages kept verbatim, for writers that do not record
	 * `firstKeptEntryId`. Replay can derive the boundary by counting backward.
	 */
	kept?: number;
}

export interface ModelEntryData {
	model: string;
}

export interface ModeEntryData {
	mode: string;
}

export interface TitleEntryData {
	title: string;
}

/** Message-entry payloads are exactly the core `Message` shape. */
export type MessageEntryData = Message;

const ENTRY_TYPES: ReadonlySet<string> = new Set(["message", "compaction", "model", "mode", "todo", "goal", "meta"]);

/** Returns a fresh opaque entry id. */
export function newEntryId(): string {
	return randomUUID().slice(0, 8);
}

/** True when `value` is one of the entry types this store understands. */
export function isEntryType(value: unknown): value is EntryType {
	return typeof value === "string" && ENTRY_TYPES.has(value);
}

/** True when `value` has the shape of a session entry. Used to tolerate torn or corrupt lines. */
export function isSessionEntry(value: unknown): value is SessionEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.id === "string" &&
		entry.id.length > 0 &&
		(entry.parentId === null || typeof entry.parentId === "string") &&
		isEntryType(entry.type) &&
		typeof entry.timestamp === "number" &&
		"data" in entry
	);
}
