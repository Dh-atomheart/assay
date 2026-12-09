/**
 * Bounded retries for provider requests.
 *
 * Only transport-shaped failures retry: 408/409/429/5xx and network errors.
 * Backoff is exponential with jitter, `retry-after` wins when present, and an
 * aborted signal stops immediately instead of waiting out a timer.
 */

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);
const DEFAULT_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 10_000;

export interface RetryOptions {
	/** Number of retries after the first attempt. */
	retries?: number;
	signal?: AbortSignal;
	onRetry?: (attempt: number, error: Error, delayMs: number) => void;
	/** Base backoff in milliseconds; lowered by tests. */
	baseDelayMs?: number;
	maxDelayMs?: number;
	/** Sleep injection point so tests do not wait on real timers. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** An HTTP failure with the status and optional `retry-after` hint. */
export class HttpError extends Error {
	readonly status: number;
	readonly retryAfter?: number;

	constructor(status: number, message: string, retryAfter?: number) {
		super(message);
		this.name = "HttpError";
		this.status = status;
		this.retryAfter = retryAfter;
	}
}

/** True when an error came from an abort rather than the network. */
export function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

/** Build an HttpError from a failed fetch response, consuming its body. */
export async function httpErrorFromResponse(response: Response, label: string): Promise<HttpError> {
	const body = await response.text().catch(() => "");
	return new HttpError(
		response.status,
		`${label} request failed with ${response.status}${body ? `: ${summarize(body)}` : ""}`,
		parseRetryAfter(response.headers.get("retry-after")),
	);
}

/** Run `fn`, retrying retryable failures with exponential backoff and jitter. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
	const retries = opts.retries ?? DEFAULT_RETRIES;
	const sleep = opts.sleep ?? defaultSleep;

	for (let attempt = 0; ; attempt++) {
		throwIfAborted(opts.signal);
		try {
			return await fn();
		} catch (caught) {
			const error = caught instanceof Error ? caught : new Error(String(caught));
			if (opts.signal?.aborted || isAbortError(error)) throw error;
			if (attempt >= retries || !isRetryable(error)) throw error;

			const delay = backoffDelay(attempt, error, opts);
			opts.onRetry?.(attempt + 1, error, delay);
			await sleep(delay, opts.signal);
		}
	}
}

function isRetryable(error: Error): boolean {
	if (error instanceof HttpError) return RETRYABLE_STATUS.has(error.status);
	// Node's fetch reports DNS/socket failures as TypeError("fetch failed").
	return error instanceof TypeError || error.name === "FetchError";
}

function backoffDelay(attempt: number, error: Error, opts: RetryOptions): number {
	if (error instanceof HttpError && error.retryAfter !== undefined) {
		return Math.max(0, error.retryAfter * 1000);
	}
	const base = opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
	const max = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
	const ceiling = Math.min(max, base * 2 ** attempt);
	// Equal jitter: never hammer the endpoint all at once, never wait too long.
	return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}

function parseRetryAfter(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(0, seconds);
	const date = Date.parse(value);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, (date - Date.now()) / 1000);
}

function summarize(body: string): string {
	const trimmed = body.trim();
	return trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		const error = new Error("The operation was aborted");
		error.name = "AbortError";
		throw error;
	}
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			const error = new Error("The operation was aborted");
			error.name = "AbortError";
			reject(error);
			return;
		}
		let timer: ReturnType<typeof setTimeout>;
		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			const error = new Error("The operation was aborted");
			error.name = "AbortError";
			reject(error);
		};
		timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
