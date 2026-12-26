import * as Obsidian from "obsidian";
import { TFile } from "obsidian";

type ExternalFileConstructor = abstract new (...args: never[]) => TFile;

/** 兼容 1.14.4+ TExternalFile（继承自 TFile）及旧版宿主无该导出的场景。 */
export function isExternalFile(file: unknown): boolean {
	if (file === null || typeof file !== "object") {
		return false;
	}
	const ExternalFileCtor = Reflect.get(Obsidian, "TExternalFile") as ExternalFileConstructor | undefined;
	if (typeof ExternalFileCtor === "function" && file instanceof ExternalFileCtor) {
		return true;
	}
	return typeof (file as { getRealPath?: unknown }).getRealPath === "function";
}

export function isVaultFile(file: unknown): file is TFile {
	return file instanceof TFile && !isExternalFile(file);
}
