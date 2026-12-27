export type ComposerToolAction = "insert-tag" | "insert-image" | "insert-time-buoy" | "insert-list" | "insert-numbered-list";
export type MemoAction = "star" | "unstar" | "set-beacon" | "remove-beacon" | "edit" | "reference" | "relations" | "open-daily" | "view-day" | "copy-text" | "copy-link" | "share-image" | "delete" | "mark-reviewed";
export type TrashAction = "restore" | "purge";
export type KnomoSimpleAction =
	| "toggle-card-menu"
	| "refresh-random-reunion"
	| "refresh-shuffle-day"
	| "random-day-back"
	| "retry-random-day"
	| "clear-trash"
	| "load-more"
	| "load-more-mobile-search"
	| "reset-list-state"
	| "close-mobile-search"
	| "open-drawer"
	| "close-drawer"
	| "toggle-scope-menu"
	| "toggle-sidebar"
	| "collapse-sidebar"
	| "refresh"
	| "open-settings"
	| "record-stats-back"
	| "record-stats-previous"
	| "record-stats-next"
	| "record-stats-retry"
	| "retry-all-memos"
	| "retry-time-buoy"
	| "time-buoy-tab-today"
	| "time-buoy-tab-upcoming"
	| "time-buoy-tab-past"
	| "load-more-time-buoy-cards"
	| "open-time-buoy"
	| "enable-time-buoy-intro"
	| "dismiss-time-buoy-intro"
	| "record-stats-view-week"
	| "record-stats-view-month"
	| "record-stats-view-year"
	| "record-stats-filter-trend"
	| "record-stats-filter-hour"
	| "record-stats-filter-notes"
	| "record-stats-filter-with-tag"
	| "record-stats-filter-no-tag"
	| "record-stats-filter-with-image"
	| "record-stats-filter-tag"
	| "record-stats-filter-references"
	| "record-stats-filter-referenced"
	| "record-stats-filter-things"
	| "record-stats-filter-favorites"
	| "record-stats-filter-max-daily-notes"
	| "record-stats-filter-max-daily-words"
	| "open-composer"
	| "toggle-compact-search"
	| "clear-reference"
	| "cancel-edit"
	| "save-input";

export type KnomoActionDispatch =
	| { type: "none" }
	| { type: KnomoSimpleAction }
	| { type: "composer-tool"; action: ComposerToolAction }
	| { type: "unknown"; action: string };

export type MemoActionDispatch =
	| { type: "none" }
	| { type: "memo-action"; action: MemoAction }
	| { type: "unknown"; action: string };

export type TrashActionDispatch =
	| { type: "none" }
	| { type: "trash-action"; action: TrashAction }
	| { type: "unknown"; action: string };

export function getKnomoActionDispatch(action: string | null): KnomoActionDispatch {
	if (action === null) return { type: "none" };
	if (isComposerToolAction(action)) return { type: "composer-tool", action };
	if (
		action === "toggle-card-menu" ||
		action === "refresh-random-reunion" ||
		action === "refresh-shuffle-day" ||
		action === "random-day-back" ||
		action === "retry-random-day" ||
		action === "clear-trash" ||
		action === "load-more" ||
		action === "load-more-mobile-search" ||
		action === "reset-list-state" ||
		action === "close-mobile-search" ||
		action === "open-drawer" ||
		action === "close-drawer" ||
		action === "toggle-scope-menu" ||
		action === "toggle-sidebar" ||
		action === "collapse-sidebar" ||
		action === "refresh" ||
		action === "open-settings" ||
		action === "record-stats-back" ||
		action === "record-stats-previous" ||
		action === "record-stats-next" ||
		action === "record-stats-retry" ||
		action === "retry-all-memos" ||
		action === "retry-time-buoy" ||
		action === "time-buoy-tab-today" ||
		action === "time-buoy-tab-upcoming" ||
		action === "time-buoy-tab-past" ||
		action === "load-more-time-buoy-cards" ||
		action === "open-time-buoy" ||
		action === "enable-time-buoy-intro" ||
		action === "dismiss-time-buoy-intro" ||
		action === "record-stats-view-week" ||
		action === "record-stats-view-month" ||
		action === "record-stats-view-year" ||
		action === "record-stats-filter-trend" ||
		action === "record-stats-filter-hour" ||
		action === "record-stats-filter-notes" ||
		action === "record-stats-filter-with-tag" ||
		action === "record-stats-filter-no-tag" ||
		action === "record-stats-filter-with-image" ||
		action === "record-stats-filter-tag" ||
		action === "record-stats-filter-references" ||
		action === "record-stats-filter-referenced" ||
		action === "record-stats-filter-things" ||
		action === "record-stats-filter-favorites" ||
		action === "record-stats-filter-max-daily-notes" ||
		action === "record-stats-filter-max-daily-words" ||
		action === "open-composer" ||
		action === "toggle-compact-search" ||
		action === "clear-reference" ||
		action === "cancel-edit" ||
		action === "save-input"
	) {
		return { type: action };
	}
	return { type: "unknown", action };
}

export function shouldRenderAfterActionDispatch(dispatch: KnomoActionDispatch): boolean {
	return dispatch.type === "open-drawer" ||
		dispatch.type === "close-drawer" ||
		dispatch.type === "toggle-scope-menu" ||
		dispatch.type === "toggle-sidebar" ||
		dispatch.type === "collapse-sidebar" ||
		dispatch.type === "toggle-compact-search" ||
		dispatch.type === "unknown";
}

export function getMemoActionDispatch(action: string | null): MemoActionDispatch {
	if (action === null) return { type: "none" };
	if (isMemoAction(action)) return { type: "memo-action", action };
	return { type: "unknown", action };
}

export function getTrashActionDispatch(action: string | null): TrashActionDispatch {
	if (action === null) return { type: "none" };
	if (isTrashAction(action)) return { type: "trash-action", action };
	return { type: "unknown", action };
}

export function isComposerToolAction(action: string): action is ComposerToolAction {
	return action === "insert-tag" ||
		action === "insert-image" ||
		action === "insert-time-buoy" ||
		action === "insert-list" ||
		action === "insert-numbered-list";
}

export function isMemoAction(action: string): action is MemoAction {
	if (action === "set-beacon" || action === "remove-beacon" || action === "star" || action === "unstar") return true;
	if (action === "share-image") return true;
	if (action === "relations") return true;
		return action === "edit" ||
		action === "reference" ||
		action === "open-daily" ||
		action === "view-day" ||
		action === "copy-text" ||
		action === "copy-link" ||
		action === "delete" ||
		action === "mark-reviewed";
}

export function isTrashAction(action: string): action is TrashAction {
	return action === "restore" || action === "purge";
}
