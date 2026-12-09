/**
 * Terminal styling.
 *
 * A theme is a tiny bag of pure string functions. When color is off every
 * function is the identity, which means callers never branch on
 * `theme.color` just to stay readable under `NO_COLOR` or a pipe.
 *
 * Colour depth is detected once: 24-bit when the terminal advertises it,
 * 256-colour when `TERM` says so, and plain 16-colour ANSI otherwise. Old
 * Windows consoles silently ignore 24-bit SGR, which is how green `+1` and red
 * `−1` end up looking colourless.
 */

export interface Theme {
	color: boolean;
	dim(s: string): string;
	bold(s: string): string;
	red(s: string): string;
	green(s: string): string;
	yellow(s: string): string;
	blue(s: string): string;
	magenta(s: string): string;
	cyan(s: string): string;
	gray(s: string): string;
	/** Semantic aliases the prompt frame and status line use. */
	accent(s: string): string;
	border(s: string): string;
	success(s: string): string;
	muted(s: string): string;
}

export type ThemeMode = "auto" | "dark" | "light" | "none";
export type ColorDepth = "truecolor" | "256" | "16";

type Rgb = readonly [number, number, number];

interface Palette {
	red: Rgb;
	green: Rgb;
	yellow: Rgb;
	blue: Rgb;
	magenta: Rgb;
	cyan: Rgb;
	gray: Rgb;
	accent: Rgb;
}

/** Readable on a dark background. */
const DARK: Palette = {
	red: [255, 107, 107],
	green: [105, 219, 124],
	yellow: [255, 212, 59],
	blue: [116, 192, 252],
	magenta: [218, 119, 242],
	cyan: [102, 217, 232],
	gray: [134, 142, 150],
	accent: [138, 180, 255],
};

/** Readable on a light background. */
const LIGHT: Palette = {
	red: [201, 42, 42],
	green: [43, 138, 62],
	yellow: [154, 103, 0],
	blue: [25, 113, 194],
	magenta: [156, 54, 181],
	cyan: [11, 114, 133],
	gray: [110, 116, 124],
	accent: [37, 99, 235],
};

const RESET_FG = "\x1b[39m";
const RESET_DIM = "\x1b[22m";
const RESET_BOLD = "\x1b[22m";

/** Turn `ui.color` into an environment the theme understands. */
export function themeEnvironment(
	color: "auto" | "always" | "never" | undefined = "auto",
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	if (color === "always") return { ...env, FORCE_COLOR: "1" };
	if (color === "never") return { ...env, FORCE_COLOR: "0" };
	return env;
}

/** What the terminal can actually render. */
export function colorDepth(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): ColorDepth {
	const forced = (env.ASSAY_COLOR_DEPTH ?? "").toLowerCase();
	if (forced === "truecolor" || forced === "24bit") return "truecolor";
	if (forced === "256") return "256";
	if (forced === "16" || forced === "ansi") return "16";

	const colorterm = (env.COLORTERM ?? "").toLowerCase();
	if (colorterm.includes("truecolor") || colorterm.includes("24bit")) return "truecolor";

	// Windows Terminal advertises itself even when COLORTERM is unset.
	if ((env.WT_SESSION ?? "") !== "") return "truecolor";

	// Legacy consoles claim `xterm-256color` but silently drop 38;5;n, which
	// leaves the whole UI grey. Stay on the 16-colour palette until the
	// terminal proves it understands more.
	if (platform === "win32") return "16";

	const term = (env.TERM ?? "").toLowerCase();
	if (term.includes("256color")) return "256";
	return "16";
}

/** Map 24-bit RGB onto the xterm 256-colour cube. */
function to256(rgb: Rgb): number {
	const channel = (value: number): number => Math.round((value / 255) * 5);
	return 16 + 36 * channel(rgb[0]) + 6 * channel(rgb[1]) + channel(rgb[2]);
}

function colorize(rgb: Rgb, s: string, depth: ColorDepth, basic: number): string {
	if (s.length === 0) return "";
	if (depth === "truecolor") return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${s}${RESET_FG}`;
	if (depth === "256") return `\x1b[38;5;${to256(rgb)}m${s}${RESET_FG}`;
	return `\x1b[${basic}m${s}${RESET_FG}`;
}

function identity(s: string): string {
	return s;
}

function enabled(force: ThemeMode, env: NodeJS.ProcessEnv | undefined, isTty: boolean): boolean {
	// An explicit "none" is the caller opting out, full stop.
	if (force === "none") return false;

	// Explicit intent beats the ambient NO_COLOR convention: a user who picks a
	// theme or forces a depth wants colour, even inside a host that sets
	// NO_COLOR=1 for its own logs.
	const forceColor = env?.FORCE_COLOR;
	if (typeof forceColor === "string") {
		return forceColor !== "0" && forceColor.toLowerCase() !== "false";
	}
	if (force === "dark" || force === "light") return true;
	if (env !== undefined && (env.ASSAY_COLOR_DEPTH ?? "") !== "") return true;

	if (env !== undefined && typeof env.NO_COLOR === "string" && env.NO_COLOR !== "") return false;

	return isTty;
}

export function createTheme(
	force: ThemeMode = "auto",
	env: NodeJS.ProcessEnv | undefined = typeof process !== "undefined" ? process.env : undefined,
	isTty: boolean = Boolean(typeof process !== "undefined" && process.stdout?.isTTY),
): Theme {
	const color = enabled(force, env, isTty);
	if (!color) {
		return {
			color: false,
			dim: identity,
			bold: identity,
			red: identity,
			green: identity,
			yellow: identity,
			blue: identity,
			magenta: identity,
			cyan: identity,
			gray: identity,
			accent: identity,
			border: identity,
			success: identity,
			muted: identity,
		};
	}

	const palette = force === "light" ? LIGHT : DARK;
	const depth = colorDepth(env);
	// An unset mode that auto-detected color still has to choose a palette.
	// Dark is the safer default; it is what most terminals ship with.
	return {
		color: true,
		dim: (s) => (s.length === 0 ? "" : `\x1b[2m${s}${RESET_DIM}`),
		bold: (s) => (s.length === 0 ? "" : `\x1b[1m${s}${RESET_BOLD}`),
		red: (s) => colorize(palette.red, s, depth, 31),
		green: (s) => colorize(palette.green, s, depth, 32),
		yellow: (s) => colorize(palette.yellow, s, depth, 33),
		blue: (s) => colorize(palette.blue, s, depth, 34),
		magenta: (s) => colorize(palette.magenta, s, depth, 35),
		cyan: (s) => colorize(palette.cyan, s, depth, 36),
		gray: (s) => colorize(palette.gray, s, depth, 90),
		accent: (s) => colorize(palette.accent, s, depth, 94),
		border: (s) => colorize(palette.gray, s, depth, 90),
		success: (s) => colorize(palette.green, s, depth, 32),
		muted: (s) => colorize(palette.gray, s, depth, 90),
	};
}
