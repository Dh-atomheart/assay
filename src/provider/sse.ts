/**
 * A Server-Sent Events parser that tolerates how real providers chunk bytes.
 *
 * It handles split UTF-8 sequences, LF/CRLF/CR line endings (including a CRLF
 * split across two chunks), comments, multi-line `data`, and a final line with
 * no trailing newline. `[DONE]` is yielded like any other data payload; the
 * caller decides what it means.
 */

export interface SSEMessage {
	event?: string;
	data: string;
}

interface ParserState {
	event: string | undefined;
	data: string[];
}

/** Parse an SSE byte stream into events. */
export async function* parseSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<SSEMessage> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const state: ParserState = { event: undefined, data: [] };
	let buffer = "";

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let end: number;
			while ((end = lineEnd(buffer)) !== -1) {
				const line = buffer.slice(0, end);
				const separator = buffer[end] === "\r" && buffer[end + 1] === "\n" ? 2 : 1;
				buffer = buffer.slice(end + separator);
				const message = handleLine(line, state);
				if (message) yield message;
			}
		}

		buffer += decoder.decode();
		if (buffer.length > 0) {
			// A lone trailing CR is a line terminator, not content.
			if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1);
			const message = handleLine(buffer, state);
			if (message) yield message;
		}

		if (state.data.length > 0) {
			const message = dispatch(state);
			if (message) yield message;
		}
	} finally {
		// Breaking out of the loop early must release the socket.
		await reader.cancel().catch(() => undefined);
	}
}

/** Index of the next line terminator, or -1 when a trailing CR needs more bytes. */
function lineEnd(buffer: string): number {
	for (let index = 0; index < buffer.length; index++) {
		const char = buffer[index];
		if (char === "\n") return index;
		if (char === "\r") {
			// Could be the first half of CRLF; wait for the next chunk.
			return index === buffer.length - 1 ? -1 : index;
		}
	}
	return -1;
}

/** Feed one line into the parser, returning a message only on a blank line. */
function handleLine(line: string, state: ParserState): SSEMessage | undefined {
	if (line === "") return dispatch(state);
	if (line.startsWith(":")) return undefined;

	const colon = line.indexOf(":");
	const field = colon === -1 ? line : line.slice(0, colon);
	const rawValue = colon === -1 ? "" : line.slice(colon + 1);
	const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

	if (field === "event") state.event = value;
	else if (field === "data") state.data.push(value);
	// `id` and `retry` are transport hints we do not need.
	return undefined;
}

/** Emit and reset the pending event when it carried any data. */
function dispatch(state: ParserState): SSEMessage | undefined {
	if (state.data.length === 0) {
		state.event = undefined;
		return undefined;
	}
	const event = state.event;
	const data = state.data.join("\n");
	state.event = undefined;
	state.data = [];
	return event === undefined ? { data } : { event, data };
}
