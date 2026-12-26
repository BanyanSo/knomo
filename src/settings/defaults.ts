import { normalizeComposerToolbar } from "./composerToolbar";
import {
	DEFAULT_DAILY_HEADING,
	DEFAULT_DESKTOP_SIDEBAR_WIDTH,
	DEFAULT_MEMO_TIME_FORMAT,
	DEFAULT_MONTHLY_DATE_HEADING_FORMAT,
	DEFAULT_MONTHLY_DATE_ORDER,
	DEFAULT_MONTHLY_MEMO_FILE_FORMAT,
	DEFAULT_MONTHLY_MEMO_FOLDER,
	SETTINGS_VERSION,
} from "../constants";
import type { KnomoSettings } from "../types/settings";

export const DEFAULT_KNOMO_SETTINGS: KnomoSettings = {
	composerToolbar: normalizeComposerToolbar(undefined),
	settingsVersion: SETTINGS_VERSION,
	dailyHeading: DEFAULT_DAILY_HEADING,
	dailyInsertPosition: "bottom",
	memoTimeFormat: DEFAULT_MEMO_TIME_FORMAT,
	monthlyMemoFolder: DEFAULT_MONTHLY_MEMO_FOLDER,
	monthlyMemoFileFormat: DEFAULT_MONTHLY_MEMO_FILE_FORMAT,
	monthlyDateHeadingFormat: DEFAULT_MONTHLY_DATE_HEADING_FORMAT,
	monthlyDateOrder: DEFAULT_MONTHLY_DATE_ORDER,
	legacyDailyHeadings: [],
	timeBuoyEnabled: false,
	recentTimeFlowEnabled: true,
	favoriteSort: "note",
	timeBuoyIntroDismissed: false,
	mobileCompactMode: "auto",
	hideMobileNativeCreateFab: false,
	reduceGlassEffects: false,
	autoFoldLongCards: false,
	desktopSidebarWidth: DEFAULT_DESKTOP_SIDEBAR_WIDTH,
	desktopSidebarCollapsed: false,
	excludeMonthlyMemosFromObsidian: true,
	managedObsidianExcludeRule: undefined,
	managedObsidianExcludeRuleOwned: false,
	pinnedTags: [],
};
