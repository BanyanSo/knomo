import type { ComposerToolbarPreferences } from "../settings/composerToolbar";
import type { FavoriteSort } from "./favorite";
export type DailyInsertPosition = "top" | "bottom";
export type MemoTimeFormat = "HH:mm:ss" | "HH:mm";
export type KnomoSettingsLoadStatus = "not_loaded" | "ready" | "unavailable";
export type MonthlyDateOrder = "asc" | "desc";
export type MobileCompactMode = "auto" | "on" | "off";

export interface KnomoSettings {
	composerToolbar: ComposerToolbarPreferences;
	monthlyLocale?: string;
	currentConfigInitialized?: boolean;
	settingsVersion: number;
	dailyHeading: string;
	dailyInsertPosition: DailyInsertPosition;
	memoTimeFormat: MemoTimeFormat;
	monthlyMemoFolder: string;
	monthlyMemoFileFormat: string;
	monthlyDateHeadingFormat: string;
	monthlyDateOrder: MonthlyDateOrder;
	legacyDailyHeadings: string[];
	timeBuoyEnabled: boolean;
	recentTimeFlowEnabled: boolean;
	favoriteSort?: FavoriteSort;
	timeBuoyIntroDismissed?: boolean;
	mobileCompactMode: MobileCompactMode;
	hideMobileNativeCreateFab?: boolean;
	reduceGlassEffects?: boolean;
	autoFoldLongCards?: boolean;
	desktopSidebarWidth: number;
	desktopSidebarCollapsed: boolean;
	excludeMonthlyMemosFromObsidian: boolean;
	managedObsidianExcludeRule?: string;
	managedObsidianExcludeRuleOwned?: boolean;
	pinnedTags: string[];
}
