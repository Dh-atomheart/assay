/**
 * Defaults shared by settings loading and the runtime.
 *
 * These are constants, not a settings object: a caller can tell "the user set
 * this" from "this is the fallback" only if the fallback never gets merged in.
 */

import type { PermissionMode } from "../core/types.ts";

export const SETTINGS_DIR_NAME = ".assay";
export const SETTINGS_FILE_NAME = "settings.json";
export const LOCAL_SETTINGS_FILE_NAME = "settings.local.json";
export const TRUST_FILE_NAME = "trusted.json";

export const DEFAULT_PERMISSION_MODE: PermissionMode = "default";
export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const DEFAULT_COMPACT_AT = 0.8;
export const DEFAULT_THEME = "auto" as const;
