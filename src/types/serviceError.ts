import type { TranslationKey } from "../i18n";

export type ServiceErrorParamValue = string | number | boolean | null;
export type ServiceErrorParams = Record<string, ServiceErrorParamValue>;

interface KnomoErrorDefinition {
	messageKey: TranslationKey;
	fallbackMessage: string;
}

export const KNOMO_ERROR_DEFINITIONS = {
	memo_anchor_preservation_failed: {
		messageKey: "service.memoAnchorPreservationFailed",
		fallbackMessage: "Cannot save while preserving the existing block reference. Keep the first paragraph and its reference unchanged, then try again. Daily was not modified.",
	},
	memo_reference_ambiguous: {
		messageKey: "service.memoReferenceAmbiguous",
		fallbackMessage: "This block reference appears more than once in the Daily note. Make the block identifiers unique before creating a reference. Daily was not modified.",
	},
	daily_insert_unsafe: {
		messageKey: "service.dailyInsertUnsafe",
		fallbackMessage: "Cannot save: the current Daily Markdown structure does not provide a safe insertion position. Daily was not modified; your input has been preserved.",
	},
	daily_notes_unavailable: {
		messageKey: "service.dailyNotesUnavailable",
		fallbackMessage: "Daily Notes core plugin is unavailable; Knomo cannot resolve the daily note.",
	},
	daily_notes_disabled: {
		messageKey: "service.dailyNotesDisabled",
		fallbackMessage: "Enable the Daily Notes core plugin in Obsidian settings. Knomo will read the Daily Notes settings automatically; you do not need to configure the daily note path in Knomo.",
	},
	auto_exclude_unsupported: {
		messageKey: "service.autoExcludeUnsupported",
		fallbackMessage: "This Obsidian environment does not support automatic exclude rule updates.",
	},
	monthly_folder_invalid_path: {
		messageKey: "settings.monthlyFolder.invalidPath",
		fallbackMessage: "Invalid Vault path.",
	},
	monthly_folder_protected_path: {
		messageKey: "settings.monthlyFolder.protectedPath",
		fallbackMessage: "Monthly folder overlaps plugin configuration.",
	},
	monthly_folder_save_failed_exclude_added: {
		messageKey: "settings.monthlyFolder.saveFailedExcludeAdded",
		fallbackMessage: "Couldn't confirm whether the folder was updated, while the exclude rule ({{rule}}) was added to Obsidian. Check Knomo settings and Obsidian's Files and links exclusions.",
	},
} as const satisfies Record<string, KnomoErrorDefinition>;

export type KnomoErrorCode = keyof typeof KNOMO_ERROR_DEFINITIONS;

export class KnomoError extends Error {
	readonly code: KnomoErrorCode;
	readonly params: ServiceErrorParams;
	readonly detail: unknown;

	constructor(code: KnomoErrorCode, params: ServiceErrorParams = {}, detail?: unknown) {
		const fallbackParams = detail === undefined || params.reason !== undefined
			? params
			: { ...params, reason: getUnknownErrorMessage(detail) };
		const message = formatFallbackMessage(KNOMO_ERROR_DEFINITIONS[code].fallbackMessage, fallbackParams);
		super(message);
		this.name = "KnomoError";
		this.code = code;
		this.params = params;
		this.detail = detail;
	}
}

function formatFallbackMessage(template: string, params: ServiceErrorParams): string {
	return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
		const value = params[name];
		return value === null || value === undefined ? match : String(value);
	});
}

function getUnknownErrorMessage(error: unknown): string {
	return error instanceof Error && error.message.length > 0 ? error.message : "Unknown error";
}
