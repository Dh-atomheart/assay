export {
	credentialsPath,
	getCredential,
	removeCredential,
	setCredential,
	storedProviders,
} from "./credentials.ts";

export type { AssaySettings, LoadedSettings } from "./settings.ts";
export {
	globalSettingsPath,
	loadSettings,
	mergeSettings,
	saveLocalSettings,
	saveSettingsFile,
} from "./settings.ts";

export type { ProjectTrust } from "./trust.ts";
export { projectTrust, trustProject } from "./trust.ts";

export {
	DEFAULT_COMPACT_AT,
	DEFAULT_HOOK_TIMEOUT_MS,
	DEFAULT_PERMISSION_MODE,
	DEFAULT_THEME,
	LOCAL_SETTINGS_FILE_NAME,
	SETTINGS_DIR_NAME,
	SETTINGS_FILE_NAME,
	TRUST_FILE_NAME,
} from "./defaults.ts";
