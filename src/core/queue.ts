/**
 * A priority queue for messages typed while the agent is busy.
 *
 * Claude Code's model, minus batching: `now` (interrupt-level) is ordered
 * before `next` (ordinary steering), and `later` (background/goal work) sits
 * behind both. Within one priority the order is FIFO. Items are removable by
 * index so `/queue drop 2` can take one back without clearing the rest.
 */

import { randomUUID } from "node:crypto";

export type QueuePriority = "now" | "next" | "later";

const RANK: Record<QueuePriority, number> = { now: 0, next: 1, later: 2 };

export interface QueuedMessage {
	id: string;
	text: string;
	priority: QueuePriority;
	/** Monotonic insertion order, used to keep FIFO within a priority. */
	seq: number;
	createdAt: number;
}

export class MessageQueue {
	private items: QueuedMessage[] = [];
	private nextSeq = 0;
	private readonly clock: () => number;

	constructor(now: () => number = Date.now) {
		this.clock = now;
	}

	enqueue(text: string, priority: QueuePriority = "next"): QueuedMessage {
		const item: QueuedMessage = {
			id: randomUUID(),
			text,
			priority,
			seq: this.nextSeq,
			createdAt: this.clock(),
		};
		this.nextSeq += 1;
		this.items.push(item);
		return item;
	}

	/** Priority order, then FIFO within a priority. */
	list(): QueuedMessage[] {
		return [...this.items].sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.seq - b.seq);
	}

	get size(): number {
		return this.items.length;
	}

	/** Remove by queue position (1-based), as shown by `/queue`. */
	removeAt(position: number): QueuedMessage | undefined {
		const sorted = this.list();
		const target = sorted[position - 1];
		if (target === undefined) return undefined;
		this.items = this.items.filter((item) => item.id !== target.id);
		return target;
	}

	remove(id: string): QueuedMessage | undefined {
		const target = this.items.find((item) => item.id === id);
		if (target === undefined) return undefined;
		this.items = this.items.filter((item) => item.id !== id);
		return target;
	}

	clear(): number {
		const dropped = this.items.length;
		this.items = [];
		return dropped;
	}

	/** Take everything, in delivery order. */
	drain(): QueuedMessage[] {
		const drained = this.list();
		this.items = [];
		return drained;
	}

	/** Take only the listed priorities, in delivery order. */
	drainOf(priorities: readonly QueuePriority[]): QueuedMessage[] {
		const wanted = new Set(priorities);
		const drained = this.list().filter((item) => wanted.has(item.priority));
		if (drained.length === 0) return [];
		const ids = new Set(drained.map((item) => item.id));
		this.items = this.items.filter((item) => !ids.has(item.id));
		return drained;
	}
}
