/**
 * Decode bytes captured from a child process.
 *
 * Three encodings show up on Windows in practice:
 *   - UTF-8, from modern CLI tools;
 *   - UTF-16LE, from Windows system tools (`wsl.exe`, some PowerShell hosts)
 *     when their output is redirected;
 *   - the ANSI/OEM code page, GBK on a Chinese system.
 *
 * Decoding UTF-16 as UTF-8 leaves a NUL between every character; decoding GBK
 * as UTF-8 produces replacement characters. Both are detectable, so detect
 * first and only then fall back to a lossy decode.
 */
export function decodeProcessOutput(buffer: Buffer): string {
	if (buffer.length === 0) return "";

	if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return stripNul(decode("utf-16le", buffer, 2));
	if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return stripNul(decode("utf-16be", buffer, 2));

	const wide = wideEndianness(buffer);
	if (wide !== undefined) return stripNul(decode(wide, buffer, 0));

	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		try {
			return new TextDecoder("gbk").decode(buffer);
		} catch {
			return buffer.toString("utf8");
		}
	}
}

/**
 * Spot UTF-16 by its interleaved NUL bytes. ASCII text in UTF-16LE has a zero
 * at every odd index; UTF-16BE puts them at even indices. A stray NUL in a
 * binary blob does not reach the thresholds below.
 */
function wideEndianness(buffer: Buffer): "utf-16le" | "utf-16be" | undefined {
	const length = Math.min(buffer.length, 4096);
	let evenZeros = 0;
	let oddZeros = 0;
	for (let index = 0; index < length; index += 1) {
		if (buffer[index] !== 0) continue;
		if (index % 2 === 0) evenZeros += 1;
		else oddZeros += 1;
	}
	const pairs = Math.floor(length / 2);
	if (pairs < 2) return undefined;
	if (oddZeros > pairs * 0.3 && evenZeros < pairs * 0.05) return "utf-16le";
	if (evenZeros > pairs * 0.3 && oddZeros < pairs * 0.05) return "utf-16be";
	return undefined;
}

function decode(label: string, buffer: Buffer, offset: number): string {
	return new TextDecoder(label, { fatal: false }).decode(buffer.subarray(offset));
}

function stripNul(text: string): string {
	return text.replace(/\u0000/g, "");
}
