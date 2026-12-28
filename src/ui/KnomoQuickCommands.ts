import {
	KNOMO_LOGO_ICON,
	KNOMO_NEW_MEMO_ICON,
	KNOMO_RANDOM_REUNION_ICON,
	KNOMO_SEARCH_ICON,
	KNOMO_TIME_BUOY_ICON,
} from "../icons";
import { t, type TranslationKey } from "../i18n";
import type { Command } from "obsidian";
import type { KnomoNavigatorCommand } from "./KnomoNavigatorView";
import type { KnomoQuickFilterCommand } from "./KnomoQuickFilterView";

const QUICK_COMMANDS = [
	["new-memo", "command.newMemo", KNOMO_NEW_MEMO_ICON],
	["search-memos", "command.searchMemos", KNOMO_SEARCH_ICON],
	["random-revisit", "nav.random", KNOMO_RANDOM_REUNION_ICON],
	["shuffle-day", "nav.shuffleDay", "calendar-days"],
	["time-buoy", "nav.timeBuoy", KNOMO_TIME_BUOY_ICON],
	["record-stats", "nav.recordStats", "chart-column-increasing"],
	["on-this-day", "filter.anniversary", "history"],
	["favorites", "favorite.title", "star"],
	["things", "nav.things", "list-todo"],
] as const satisfies ReadonlyArray<readonly [string, TranslationKey, string]>;

export type KnomoQuickCommand = typeof QUICK_COMMANDS[number][0];

export function isKnomoQuickCommand(value: unknown): value is KnomoQuickCommand {
	return QUICK_COMMANDS.some(([id]) => id === value);
}

function createKnomoQuickCommands(execute: (command: KnomoQuickCommand) => Promise<void>): Command[] {
	return QUICK_COMMANDS.map(([id, key, icon]) => ({
		id,
		name: t(key),
		icon,
		callback: () => execute(id),
	}));
}

export interface KnomoAllCommandHandlers {
	openView(): void;
	openNavigatorSidebar(): void;
	openQuickFilterSidebar(): void;
	executeQuickCommand(command: KnomoQuickCommand): Promise<void>;
	clearTrash(): void;
}

export function createKnomoAllCommands(handlers: KnomoAllCommandHandlers): Command[] {
	return [
		{
			id: "open-view",
			name: t("app.openKnomo"),
			icon: KNOMO_LOGO_ICON,
			callback: () => handlers.openView(),
		},
		{
			id: "open-navigator-sidebar",
			name: t("command.openNavigatorSidebar"),
			icon: "panel-left",
			callback: () => handlers.openNavigatorSidebar(),
		},
		{
			id: "open-quick-filter-sidebar",
			name: t("command.openQuickFilterSidebar"),
			icon: "panel-right",
			callback: () => handlers.openQuickFilterSidebar(),
		},
		...createKnomoQuickCommands((command) => handlers.executeQuickCommand(command)),
		{
			id: "clear-trash",
			name: t("trash.clear"),
			icon: "trash-2",
			callback: () => handlers.clearTrash(),
		},
	];
}

export interface QuickCommandView {
	waitForQuickCommands(): Promise<boolean>;
	isBusyForCommand?(): boolean;
	executeQuickCommand(command: KnomoQuickCommand): void;
	executeNavigatorCommand?(command: KnomoNavigatorCommand): void;
	executeQuickFilterCommand?(command: KnomoQuickFilterCommand): boolean | void;
}

interface QuickCommandOptions<Leaf> {
	getLeaves(): Leaf[];
	getActiveLeaf(): Leaf | null;
	isSidePanelLeaf?(leaf: Leaf): boolean;
	createLeaf(): Leaf;
	openLeaf(leaf: Leaf): Promise<void>;
	loadLeaf(leaf: Leaf): Promise<void>;
	revealLeaf(leaf: Leaf): Promise<void>;
	focusLeaf(leaf: Leaf): void;
	getView(leaf: Leaf): QuickCommandView | null;
	isTimeBuoyEnabled(): boolean;
	showNotice(message: string): void;
}

/** 仅保留一次打开任务和最后一个入口意图，不保存视图或命令历史。 */
export class KnomoQuickCommandController<Leaf> {
	private revision = 0;
	private disposed = false;
	private target: Leaf | null = null;
	private lastActiveMainLeaf: Leaf | null = null;
	private opening: { leaf: Leaf; ready: Promise<void> } | null = null;

	constructor(private readonly options: QuickCommandOptions<Leaf>) {}

	cancel(): void {
		this.revision += 1;
		this.target = null;
	}

	activeLeafChanged(leaf: Leaf | null): void {
		if (leaf !== null) {
			if (this.options.getLeaves().includes(leaf)) {
				this.lastActiveMainLeaf = leaf;
			} else if (!this.options.isSidePanelLeaf?.(leaf)) {
				this.lastActiveMainLeaf = null;
			}
		}
		if (this.target !== null && leaf !== this.target) this.cancel();
	}

	dispose(): void {
		this.disposed = true;
		this.lastActiveMainLeaf = null;
		this.cancel();
	}

	selectTargetLeaf(): Leaf | null {
		if (this.disposed) return null;
		if (this.opening !== null) return this.opening.leaf;
		const leaves = this.options.getLeaves();
		const active = this.options.getActiveLeaf();
		if (active !== null && leaves.includes(active)) {
			this.lastActiveMainLeaf = active;
			return active;
		}
		if (active !== null && this.options.isSidePanelLeaf?.(active)) {
			if (this.lastActiveMainLeaf !== null && leaves.includes(this.lastActiveMainLeaf)) {
				return this.lastActiveMainLeaf;
			}
		} else if (active !== null) {
			this.lastActiveMainLeaf = null;
		}
		return leaves[0] ?? null;
	}

	async execute(command: KnomoQuickCommand): Promise<void> {
		await this.runOnTargetView(
			() => this.checkEnabled(command),
			(view) => view.executeQuickCommand(command),
		);
	}

	async executeNavigatorCommand(command: KnomoNavigatorCommand): Promise<boolean> {
		return this.runOnTargetView(
			() => command.type !== "nav" || command.nav !== "time-buoy" || this.checkEnabled("time-buoy"),
			(view) => view.executeNavigatorCommand?.(command),
		);
	}

	async executeQuickFilterCommand(command: KnomoQuickFilterCommand): Promise<boolean> {
		return this.runOnTargetView(
			() => true,
			(view) => view.executeQuickFilterCommand?.(command),
		);
	}

	private async runOnTargetView(
		checkEnabled: () => boolean,
		invoke: (view: QuickCommandView) => boolean | void,
	): Promise<boolean> {
		this.cancel();
		if (this.disposed || !checkEnabled()) return false;
		const revision = this.revision;
		const current = () => !this.disposed && revision === this.revision;
		try {
			const leaves = this.options.getLeaves();
			const opening = this.opening;
			const leaf = this.selectTargetLeaf() ?? this.options.createLeaf();
			this.target = leaf;
			if (opening !== null) {
				await opening.ready;
			} else if (!leaves.includes(leaf)) {
				// 先发布任务，再启动宿主调用，避免同步事件重入创建第二个标签页。
				const task = { leaf, ready: Promise.resolve().then(async () => {
					if (!this.disposed && this.target === leaf) await this.options.openLeaf(leaf);
				}) };
				this.opening = task;
				try { await task.ready; }
				finally { if (this.opening === task) this.opening = null; }
			}
			if (!current() || !this.options.getLeaves().includes(leaf) || !checkEnabled()) return false;
			// 先加载休眠视图，等待期间用户切页时可以取消，避免迟到的 reveal 抢焦点。
			await this.options.loadLeaf(leaf);
			if (!current() || !this.options.getLeaves().includes(leaf)) return false;
			const view = this.options.getView(leaf);
			if (view === null || !await view.waitForQuickCommands()) {
				if (current() && this.options.getLeaves().includes(leaf)) throw new Error("Knomo view did not initialize.");
				return false;
			}
			if (!current() || !this.options.getLeaves().includes(leaf)
				|| this.options.getView(leaf) !== view || !checkEnabled()) return false;
			// 输入法组合或保存中不抢夺主视图焦点、不执行会打断当前会话的跳转。
			if (view.isBusyForCommand?.()) return false;
			await this.options.revealLeaf(leaf);
			if (!current() || !this.options.getLeaves().includes(leaf)
				|| this.options.getView(leaf) !== view || !checkEnabled() || view.isBusyForCommand?.()) return false;
			this.options.focusLeaf(leaf);
			if (!current() || this.options.getActiveLeaf() !== leaf || view.isBusyForCommand?.()) return false;
			const result = invoke(view);
			return result !== false;
		} catch (error) {
			if (current()) this.options.showNotice(t("command.openFailed", { error: String(error) }));
			return false;
		} finally {
			if (current()) this.target = null;
		}
	}

	private checkEnabled(command: KnomoQuickCommand): boolean {
		if (command !== "time-buoy" || this.options.isTimeBuoyEnabled()) return true;
		this.options.showNotice(t("command.timeBuoyDisabled"));
		return false;
	}
}
