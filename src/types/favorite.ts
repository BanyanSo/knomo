import type { FavoriteSelection } from "../services/FavoriteStore";

export type FavoriteSort = "note" | "starred";
export type FavoriteTime = Pick<FavoriteItem, "favoriteId" | "starredAt">;
export type FavoriteCandidate = FavoriteTime & { path: string };

export interface FavoriteQueryProgress {
	persisted: number;
	located: number;
	matched: number;
	missing: number;
	waiting: number;
}

export type FavoriteQueryCursor = {
	version: number;
	catalogRevision: number;
	filter: string;
	progress: FavoriteQueryProgress;
	identity?: FavoriteSelection;
	catalogState?: string;
} & ({ sort?: "note"; date: string } | { sort: "starred"; offset: number });

export interface FavoriteItem {
	favoriteId: string;
	sourcePath: string;
	blockId: string;
	memoTime: string;
	starredAt: string;
}

export interface FavoriteCollection {
	kind: "knomo-favorite";
	version: 1;
	collectionId: string;
	items: FavoriteItem[];
}

export function favoriteLocation(path: string, blockId: string): string {
	return path + "\0" + blockId;
}
