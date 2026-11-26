import { t } from "../i18n";
import type { FavoriteService } from "../services/FavoriteService";
import type { FavoriteQueryProgress } from "../types/favorite";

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
