import { setIcon } from "obsidian";
import { t } from "../i18n";
import { KNOMO_CALENDAR_STAR_ICON } from "../icons";
import type { FavoriteService } from "../services/FavoriteService";
import type { FavoriteQueryProgress, FavoriteSort, FavoriteTime } from "../types/favorite";
import type { MemoViewItem } from "../types/memoView";
import type { CatalogFeatureCursor, CatalogMemoItem } from "../types/catalogView";
import { createBeyondTodayContext, type BeyondTodayContext } from "./BeyondTodayPresentation";
import { positionDesktopMenu } from "./DesktopMenuPosition";
import { renderKnomoMenuOption } from "./KnomoHeaderSearch";
import { formatObservationDisplayTime } from "./MemoDisplayFormatters";
import { canFocusSurface } from "./NavigationFocus";
import { renderResultCountSummary, syncResultCountSummary, type ResultCountSummary } from "./ResultCountSummary";

export interface FavoriteRefreshContinuation {
	key: string;
	cursor: CatalogFeatureCursor;
	memos: MemoViewItem[];
	pagesRead: number;
}

export function getFavoriteRefreshContinuation(continuation: FavoriteRefreshContinuation | undefined, key: string,
	favorites: (Pick<FavoriteService, "revision" | "status"> & Partial<Pick<FavoriteService, "identity" | "isCurrent">>) | null | undefined,
): FavoriteRefreshContinuation | undefined {
	const cursor = continuation?.cursor.favorites;
	return continuation?.key === key && cursor !== undefined && favorites?.isCurrent?.() !== false
		&& favorites?.status === "ready" && cursor.version === favorites.revision && cursor.identity === favorites.identity
		? continuation : undefined;
}

export function hasReadableFavoritesOutsideWindow(previous: readonly MemoViewItem[], next: readonly MemoViewItem[],
	canRead: (memo: MemoViewItem) => boolean,
): boolean {
	const ids = new Set(next.map(memo => memo.catalog?.favorite?.favoriteId));
	return previous.some(memo => {
		const id = memo.catalog?.favorite?.favoriteId;
		return id !== undefined && !ids.has(id) && canRead(memo);
	});
}

export interface FavoriteTimeContext {
	key: string;
	calendar: BeyondTodayContext;
	timeZone: string;
}

export interface FavoriteTimePresentation extends FavoriteTime {
	sort: FavoriteSort;
	date: string;
	dailyDate: string;
	primary: string;
	secondary: string;
}

const localStarredFormat = new WeakMap<FavoriteTimeContext, Intl.DateTimeFormat>();
const timePresentations = new WeakMap<FavoriteTimeContext, WeakMap<CatalogMemoItem, FavoriteTimePresentation>>();
export const FAVORITE_SORT_ICONS = { note: "calendar-days", starred: KNOMO_CALENDAR_STAR_ICON } as const;

export function createFavoriteTimeContext(now = new Date()): FavoriteTimeContext {
	const calendar = createBeyondTodayContext(now);
	const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
	return { calendar, timeZone, key: JSON.stringify([calendar.today, timeZone, now.getTimezoneOffset()]) };
}

export function getFavoriteTimePresentation(memo: MemoViewItem, sort: FavoriteSort | undefined,
	context: FavoriteTimeContext | undefined): FavoriteTimePresentation | undefined {
	const favorite = memo.catalog?.favorite;
	if (!sort || !context || !favorite || !memo.catalog) return undefined;
	let cache = timePresentations.get(context);
	if (!cache) {
		cache = new WeakMap();
		timePresentations.set(context, cache);
	}
	const cached = cache.get(memo.catalog);
	if (cached?.sort === sort) return cached;
	const observation = memo.catalog.observation;
	const dailyDate = observation.logicalDate;
	let formatter = localStarredFormat.get(context);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-GB-u-hc-h23", {
			timeZone: context.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
			hour: "2-digit", minute: "2-digit", second: "2-digit",
		});
		localStarredFormat.set(context, formatter);
	}
	const values = Object.fromEntries(formatter.formatToParts(new Date(favorite.starredAt)).map(part => [part.type, part.value]));
	const starredDate = `${values.year.padStart(4, "0")}-${values.month}-${values.day}`;
	const date = sort === "starred" ? starredDate : dailyDate;
	const other = sort === "starred" ? dailyDate : starredDate;
	const presentation = {
		...favorite, sort, date, dailyDate,
		primary: sort === "starred" ? `${starredDate} ${values.hour}:${values.minute}:${values.second}`
			: formatObservationDisplayTime(observation),
		secondary: date.slice(0, 4) === other.slice(0, 4) ? other.slice(5) : other,
	};
	cache.set(memo.catalog, presentation);
	return presentation;
}

export function syncFavoriteSortSummary(root: HTMLElement, sort: FavoriteSort | undefined, summary: ResultCountSummary | null,
	open: (trigger: HTMLButtonElement) => void,
): HTMLElement | null {
	let toolbar = root.querySelector<HTMLElement>(":scope > .knomo-favorite-sort-summary");
	if (sort === undefined) {
		toolbar?.remove();
		return null;
	}
	if (!toolbar) {
		toolbar = root.createDiv({ cls: "knomo-list-toolbar knomo-favorite-sort-summary" });
		const button = toolbar.createEl("button", { cls: "knomo-inline-button knomo-favorite-sort", attr: {
			type: "button", "aria-haspopup": "menu", "aria-expanded": "false",
		} });
		setIcon(button.createSpan({ cls: "knomo-favorite-sort-icon", attr: { "aria-hidden": "true" } }), "calendar-arrow-down");
		button.createSpan({ cls: "knomo-favorite-sort-label" });
		button.addEventListener("click", event => { event.stopPropagation(); open(button); });
	}
	const label = toolbar.querySelector<HTMLElement>(".knomo-favorite-sort-label")!;
	const text = t(`favorite.sort.${sort}`);
	if (label.textContent !== text) label.setText(text);
	const previous = toolbar.querySelector<HTMLElement>(".knomo-result-summary");
	if (summary && previous) syncResultCountSummary(previous, summary);
	else if (summary) toolbar.prepend(renderResultCountSummary(toolbar, summary));
	else previous?.remove();
	if (root.firstElementChild !== toolbar) root.prepend(toolbar);
	return toolbar;
}

export function openDesktopFavoriteSortMenu(trigger: HTMLButtonElement, sort: FavoriteSort,
	select: (sort: FavoriteSort) => void, onClose: () => void,
): (() => void) | undefined {
	const toolbar = trigger.parentElement;
	const bounds = toolbar?.parentElement;
	const doc = trigger.ownerDocument;
	const win = doc.defaultView;
	if (!toolbar || !bounds || !win || !trigger.isConnected) return;
	const surface = bounds.closest<HTMLElement>(".knomo-content-column") ?? toolbar;
	const menu = surface.createDiv({ cls: "knomo-scope-popover knomo-favorite-sort-popover", attr: { role: "menu" } });
	const events = new win.AbortController();
	const options = { signal: events.signal };
	const close = (): void => {
		events.abort();
		observer.disconnect();
		menu.remove();
		trigger.setAttr("aria-expanded", "false");
		onClose();
	};
	const returnFocus = (): void => {
		const current = bounds.querySelector<HTMLButtonElement>(".knomo-favorite-sort");
		if (current && canFocusSurface(current)) current.focus({ preventScroll: true });
	};
	const buttons = (["note", "starred"] as const).map(option => {
		const active = option === sort;
		const button = renderKnomoMenuOption(menu, { label: t(`favorite.sort.${option}`), icon: FAVORITE_SORT_ICONS[option] },
			active ? "knomo-scope-option is-active" : "knomo-scope-option", { role: "menuitemradio", "aria-checked": String(active), tabindex: "-1" });
		button.addEventListener("click", event => {
			event.stopPropagation();
			close();
			select(option);
			returnFocus();
		}, options);
		return button;
	});
	const dismissOutside = (event: Event): void => {
		if (event.target instanceof win.Node && !menu.contains(event.target) && !trigger.contains(event.target)) close();
	};
	menu.addEventListener("keydown", event => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close();
			returnFocus();
		} else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
			event.preventDefault();
			event.stopPropagation();
			const next = event.key === "Home" ? buttons[0] : event.key === "End" ? buttons[buttons.length - 1]
				: buttons.find(button => button !== doc.activeElement);
			next?.focus({ preventScroll: true });
		}
	}, options);
	const observer = new win.MutationObserver(() => { if (!trigger.isConnected) close(); });
	observer.observe(doc.body, { childList: true, subtree: true });
	doc.addEventListener("pointerdown", dismissOutside, { ...options, capture: true });
	doc.addEventListener("focusin", dismissOutside, options);
	bounds.addEventListener("scroll", close, { ...options, passive: true });
	const position = () => { positionDesktopMenu(menu, trigger, bounds, "end", 0); };
	win.addEventListener("resize", position, options);
	position();
	trigger.setAttr("aria-expanded", "true");
	menu.addClass("is-open");
	// 等面板可聚焦后将键盘操作交给当前选项。
	buttons.find(button => button.getAttribute("aria-checked") === "true")?.focus({ preventScroll: true });
	return close;
}

export function getFavoriteFeedback(
	favorites: FavoriteService | null, progress: FavoriteQueryProgress | undefined, hasResults: boolean, hasMore: boolean,
	queryFailed = false,
): { title: string; description: string; loading?: true } | null {
	const status = favorites?.status ?? "loading";
	if (status === "ready" && favorites?.persistedCount === 0) {
		return { title: t("favorite.empty.title"), description: t("favorite.empty.description") };
	}
	if (status === "error" || queryFailed) {
		const path = favorites?.store?.getState().path;
		return {
			title: t("favorite.error.title"),
			description: path ? t("favorite.currentPath", { path }) : "",
		};
	}
	if (status === "loading" || !progress) return { title: t("favorite.loading.title"), description: "", loading: true };
	if (!hasResults && hasMore) return { title: t("favorite.more.title"), description: "" };
	if (progress.waiting || progress.missing) return hasResults
		? { title: t("favorite.partial.title"), description: "" }
		: { title: t("favorite.missing.title"), description: t("favorite.missing.description") };
	if (!hasResults) return { title: t("favorite.noMatch.title"), description: t("favorite.noMatch.description") };
	return null;
}
