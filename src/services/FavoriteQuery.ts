import type { CatalogFeatureCursor, CatalogFeatureFilter, CatalogFeatureQuery, CatalogMemoItem, CatalogMemoPage } from "../types/catalogView";
import type { CatalogReadService } from "./CatalogReadService";
import type { FavoriteService } from "./FavoriteService";
import { getCatalogQueryKey, narrowCatalogQuery } from "./SearchMatching";
import { catalogObservationKey, sameObservationHandle, type ObservationHandle } from "../types/catalog";
import { CatalogDiscoveryInvalidatedError } from "./CatalogReadService";
import { CATALOG_OBSERVATION_READ_BATCH_LIMIT, clampPageLimit } from "./MemoCatalogStore";
import type { FavoriteQueryCursor, FavoriteQueryProgress, FavoriteSort, FavoriteTime } from "../types/favorite";

const FAVORITE_DATE_BATCH_SIZE = 32;
const FAVORITE_CANDIDATE_BATCH_SIZE = 32;
const FAVORITE_CANDIDATE_PAGE_BUDGET = 4 * FAVORITE_CANDIDATE_BATCH_SIZE;
type FavoritePage = CatalogMemoPage & { favoriteProgress: FavoriteQueryProgress };
type ConfirmedFavorite = ObservationHandle & FavoriteTime;

export async function queryFavorites(
	service: CatalogReadService, favorites: FavoriteService, request: CatalogFeatureQuery, signal?: AbortSignal, sort: FavoriteSort = "note",
): Promise<FavoritePage> {
	const version = favorites.revision;
	const identity = favorites.identity;
	const check = checkFavoriteRevision(favorites, version, signal);
	const storeVersion = service.getQueryStoreVersion?.();
	const filter = getCatalogQueryKey(request);
	const normalized = { ...request, ...narrowCatalogQuery(request) };
	const cursor = request.cursor?.favorites;
	const progress = cursor ? { ...cursor.progress } : { persisted: favorites.persistedCount, located: 0, matched: 0, missing: 0, waiting: 0 };
	const probe = () => service.query({ limit: 1, matchNone: true, hasReferrers: normalized.matchNone ? undefined : request.hasReferrers }, signal);
	const metadata = await probe();
	check();
	if (metadata.readState === "storage_unavailable") return { ...metadata, favoriteProgress: progress };
	const catalogState = getCatalogState(metadata);
	if (request.cursor && (!cursor || cursor.version !== version || cursor.filter !== filter
		|| cursor.catalogRevision !== metadata.catalogRevision || (cursor.sort ?? "note") !== sort
		|| cursor.identity !== identity || cursor.catalogState !== JSON.stringify([storeVersion, catalogState]))) {
		return { ...metadata, invalidated: true, favoriteProgress: progress };
	}
	if (metadata.invalidated || favorites.status !== "ready" || !progress.persisted) {
		return { ...metadata, favoriteProgress: progress };
	}
	if (normalized.matchNone) {
		// 日期冲突等条件已经排除所有可定位候选，无需逐页消费轻量快照。
		progress.missing += groupFavoriteDates(favorites, normalized).undated;
		return { ...metadata, favoriteProgress: progress };
	}
	const continuation = { version, identity, catalogRevision: metadata.catalogRevision, filter,
		catalogState: JSON.stringify([storeVersion, catalogState]), progress };
	const checkPage = (page: CatalogMemoPage) => {
		check();
		if (favorites.identity !== identity || storeVersion !== service.getQueryStoreVersion?.()
			|| page.invalidated || getCatalogState(page) !== catalogState) throw new CatalogDiscoveryInvalidatedError();
	};
	if (sort === "starred") {
		const result = await queryStarred(service, favorites, normalized, metadata, continuation,
			cursor?.sort === "starred" ? cursor.offset : 0, check, checkPage, signal);
		if (result.readState === "storage_unavailable") return result;
		const final = await probe();
		check();
		if (final.readState === "storage_unavailable") return { ...final, favoriteProgress: progress };
		checkPage(final);
		return result;
	}

	const { dates, undated } = groupFavoriteDates(favorites, request);
	if (!cursor) progress.missing += undated;
	const sortedDates = [...dates.keys()].sort().reverse();
	let index = cursor && cursor.sort !== "starred" ? sortedDates.indexOf(cursor.date) : 0;
	if (index < 0) return { ...metadata, invalidated: true, favoriteProgress: progress };
	const end = Math.min(index + FAVORITE_DATE_BATCH_SIZE, sortedDates.length);
	const limit = clampPageLimit(request.limit);
	const dateCursor = (date: string) => ({ ...continuation, date });
	const items: CatalogMemoItem[] = [];
	let nextCursor: CatalogFeatureCursor | null = null;
	for (; index < end && items.length < limit; index++) {
		const date = sortedDates[index];
		const { expected, located, missing, waiting } = await resolveFavoriteDate(
			service, favorites, dates.get(date)!, request, metadata, check, signal);
		const continuing = cursor?.sort !== "starred" && cursor?.date === date && request.cursor?.catalog != null;
		if (!continuing) {
			progress.located += located;
			progress.missing += missing;
			progress.waiting += waiting;
		}
		if (!expected.size) continue;
		const page = await service.query({
			...request, fromDate: date, toDate: date, logicalDates: [date], observationKeys: [...expected.keys()],
			limit: limit - items.length, cursor: continuing ? request.cursor : null,
		}, signal);
		check();
		if (page.readState === "storage_unavailable") {
			return { ...page, items: [], nextCursor: null, favoriteProgress: progress };
		}
		checkPage(page);
		items.push(...confirmPage(page, expected));
		progress.matched += page.items.length;
		if (page.nextCursor) {
			nextCursor = { ...page.nextCursor, favorites: dateCursor(date) };
			break;
		}
	}
	// 一批可能没有匹配项。日期边界游标独立于 Catalog 的同日位置。
	if (!nextCursor && index < sortedDates.length) nextCursor = { catalog: null, favorites: dateCursor(sortedDates[index]) };
	check();
	return { ...metadata, items, nextCursor, favoriteProgress: reportProgress(progress, metadata) };
}

function getCatalogState(page: CatalogMemoPage): string {
	return JSON.stringify([page.catalogRevision, page.coverage, page.lifecycle, page.relationsVersion, page.status.relations]);
}

function reportProgress(progress: FavoriteQueryProgress, metadata: CatalogMemoPage): FavoriteQueryProgress {
	return metadata.status.relations?.complete === false ? { ...progress, waiting: Math.max(1, progress.waiting) } : progress;
}

function confirmPage(page: CatalogMemoPage, expected: ReadonlyMap<string, ConfirmedFavorite>): CatalogMemoItem[] {
	return page.items.map(item => {
		const handle = expected.get(item.observation.observationKey);
		if (!handle || !sameObservationHandle(handle, item.observationHandle)) throw new CatalogDiscoveryInvalidatedError();
		return { ...item, favorite: { favoriteId: handle.favoriteId, starredAt: handle.starredAt } };
	});
}

async function queryStarred(
	service: CatalogReadService, favorites: FavoriteService, request: CatalogFeatureQuery, metadata: CatalogMemoPage,
	continuation: Omit<FavoriteQueryCursor, "sort">, offset: number, check: () => void, checkPage: (page: CatalogMemoPage) => void,
	signal?: AbortSignal,
): Promise<FavoritePage> {
	const { progress } = continuation;
	const candidates = favorites.getStarredCandidates();
	const limit = clampPageLimit(request.limit);
	const end = Math.min(offset + FAVORITE_CANDIDATE_PAGE_BUDGET, candidates.length);
	const paths = new Map<string, { bindings: Map<string, ConfirmedFavorite>; indexed: boolean; waiting: boolean }>();
	const items: CatalogMemoItem[] = [];
	while (offset < end && items.length < limit) {
		check();
		const size = Math.min(end - offset, CATALOG_OBSERVATION_READ_BATCH_LIMIT, clampPageLimit(FAVORITE_CANDIDATE_BATCH_SIZE));
		const expected = new Map<string, ConfirmedFavorite>();
		const batch = [];
		for (const candidate of candidates.slice(offset, offset + size)) {
			const date = favorites.getDate(candidate.path);
			if (date && !matchesFavoriteDate(date, request)) {
				batch.push({});
				continue;
			}
			if (!date) {
				batch.push({ missing: true });
				continue;
			}
			let path = paths.get(candidate.path);
			if (!path) {
				const state = await favorites.resolve(candidate.path);
				check();
				const indexed = state.status === "ready"
					&& await service.getFileSourceRevision(candidate.path, metadata.catalogRevision, signal) === state.revision;
				check();
				path = {
					bindings: new Map(state.status === "ready" ? [...state.bindings.values()].map(handle => [handle.favoriteId, handle]) : []),
					indexed, waiting: state.status === "waiting" || (state.status === "missing" && metadata.readState === "history_building"),
				};
				paths.set(candidate.path, path);
			}
			const handle = path.bindings.get(candidate.favoriteId);
			const key = handle && catalogObservationKey(handle);
			if (handle && key && path.indexed && (!request.observationKeys || request.observationKeys.includes(key))) expected.set(key, handle);
			batch.push({ key, located: !!handle, waiting: path.waiting || (!!handle && !path.indexed),
				missing: !handle && !path.waiting });
		}
		const matched = new Map<string, CatalogMemoItem>();
		if (expected.size) {
			const page = await service.query({ ...request, limit: expected.size, cursor: null, observationKeys: [...expected.keys()] }, signal);
			check();
			if (page.readState === "storage_unavailable") return { ...page, items: [], nextCursor: null, favoriteProgress: progress };
			checkPage(page);
			for (const item of confirmPage(page, expected)) matched.set(item.favorite!.favoriteId, item);
		}
		for (const candidate of batch) {
			const item = candidate.key && matched.get(candidates[offset].favoriteId);
			offset++;
			progress.located += Number(!!candidate.located);
			progress.missing += Number(!!candidate.missing);
			progress.waiting += Number(!!candidate.waiting);
			if (item) { items.push(item); progress.matched++; }
			if (items.length === limit) break;
		}
	}
	const nextCursor: CatalogFeatureCursor | null = offset < candidates.length
		? { catalog: null, favorites: { ...continuation, sort: "starred", offset } } : null;
	return { ...metadata, items, nextCursor, favoriteProgress: reportProgress(progress, metadata) };
}

export async function countFavorites(service: CatalogReadService, favorites: FavoriteService,
	request: CatalogFeatureFilter, metadata: Pick<CatalogMemoPage, "catalogRevision" | "readState">
		& Partial<Pick<CatalogMemoPage, "coverage" | "lifecycle" | "relationsVersion">>, signal: AbortSignal,
): Promise<number | null> {
	const check = checkFavoriteRevision(favorites, favorites.revision, signal);
	const storeVersion = service.getQueryStoreVersion?.();
	check();
	const { dates, undated } = groupFavoriteDates(favorites, request);
	if (undated || favorites.status !== "ready") return null;
	let total = 0;
	// 每次仅核对一个日期的收藏锚点，再用 Catalog 计数，不构造后续页卡片。
	for (const [date, paths] of dates) {
		check();
		const { expected, missing, waiting } = await resolveFavoriteDate(service, favorites, paths, request, metadata, check, signal);
		if (missing || waiting) return null;
		if (expected.size === 0) continue;
		const result = await service.count({
			...request, fromDate: date, toDate: date, logicalDates: [date], observationKeys: [...expected.keys()],
		}, signal);
		check();
		if (result.catalogRevision !== metadata.catalogRevision || !result.complete || result.count === null
			|| (metadata.coverage && JSON.stringify(result.coverage) !== JSON.stringify(metadata.coverage))
			|| (request.hasReferrers && service.relations.revision !== metadata.relationsVersion)) return null;
		total += result.count;
	}
	if (metadata.lifecycle) {
		const current = await service.query({ limit: 1, matchNone: true, hasReferrers: request.hasReferrers }, signal);
		check();
		if (current.invalidated || current.readState !== metadata.readState || current.catalogRevision !== metadata.catalogRevision
			|| storeVersion !== service.getQueryStoreVersion?.() || current.relationsVersion !== metadata.relationsVersion
			|| JSON.stringify(current.lifecycle) !== JSON.stringify(metadata.lifecycle)
			|| JSON.stringify(current.coverage) !== JSON.stringify(metadata.coverage)) return null;
	}
	return total;
}

function checkFavoriteRevision(favorites: FavoriteService, version: number, signal?: AbortSignal): () => void {
	const identity = favorites.identity;
	return () => {
		signal?.throwIfAborted();
		if (favorites.isCurrent?.() === false || identity !== favorites.identity || version !== favorites.revision) throw new CatalogDiscoveryInvalidatedError();
	};
}

function groupFavoriteDates(favorites: FavoriteService, request: CatalogFeatureFilter) {
	const dates = new Map<string, string[]>();
	let undated = 0;
	for (const path of favorites.paths()) {
		const date = favorites.getDate(path);
		if (!date) {
			undated += favorites.countAt(path);
			continue;
		}
		if (!matchesFavoriteDate(date, request)) continue;
		const paths = dates.get(date) ?? [];
		paths.push(path);
		dates.set(date, paths);
	}
	return { dates, undated };
}

function matchesFavoriteDate(date: string, request: CatalogFeatureFilter): boolean {
	return (!request.logicalDates || request.logicalDates.includes(date))
		&& !narrowCatalogQuery({ ...request, logicalDates: [date] }).matchNone;
}

async function resolveFavoriteDate(service: CatalogReadService, favorites: FavoriteService, paths: readonly string[],
	request: CatalogFeatureFilter, metadata: Pick<CatalogMemoPage, "catalogRevision" | "readState">, check: () => void, signal?: AbortSignal,
) {
	const expected = new Map<string, ConfirmedFavorite>();
	let located = 0, missing = 0, waiting = 0;
	for (const path of paths) {
		const total = favorites.countAt(path);
		const state = await favorites.resolve(path);
		check();
		if (state.status === "missing") {
			if (metadata.readState === "history_building") waiting += total;
			else missing += total;
			continue;
		}
		if (state.status !== "ready") { waiting += total; continue; }
		const indexed = await service.getFileSourceRevision(path, metadata.catalogRevision, signal);
		check();
		located += state.bindings.size;
		missing += total - state.bindings.size;
		if (indexed !== state.revision) { waiting += state.bindings.size; continue; }
		for (const handle of state.bindings.values()) {
			const key = catalogObservationKey(handle);
			if (!request.observationKeys || request.observationKeys.includes(key)) expected.set(key, handle);
		}
	}
	return { expected, located, missing, waiting };
}
