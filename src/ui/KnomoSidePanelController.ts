import { Platform, WorkspaceMobileDrawer } from "obsidian";
import type { Side, Workspace, WorkspaceItem, WorkspaceLeaf, WorkspaceSidedock } from "obsidian";

import { KNOMO_VIEW_TYPE } from "../constants";

export type OpenFixedLeftSidebarResult = "opened" | "cancelled" | "unavailable";

export interface SidePanelSpec {
	type: string;
	side: Side;
}

export interface KnomoSidePanelControllerOptions<Leaf = WorkspaceLeaf> {
	panels: readonly SidePanelSpec[];
	isLayoutReady(): boolean;
	isNativeMobile(): boolean;
	getLeavesOfType(type: string): Leaf[];
	getActiveLeaf(): Leaf | null;
	isSidePanelLeaf(leaf: Leaf): boolean;
	isKnomoMainLeaf(leaf: Leaf): boolean;
	hasVisibleKnomoMainLeaf(): boolean;
	ensureSideLeaf(type: string, side: Side): Promise<Leaf>;
	revealLeaf(leaf: Leaf): Promise<void>;
	onMountFailed?(type: string, error: unknown): void;
}

export interface SideSplitLike {
	collapsed?: boolean;
	collapse?: () => void;
	expand?: () => void;
}

/**
 * 管理原生手机进入 Knomo 时的侧栏面板自动挂载、复用、并发合并与按需打开。
 * 不长期持有视图实例，不在普通笔记启动时主动创建，不在本次停留期间反复抢占用户选择，卸载不移除宿主面板。
 */
export class KnomoSidePanelController<Leaf = WorkspaceLeaf> {
	private disposed = false;
	private hasSyncedOnce = false;
	private inKnomoSession = false;
	private lastNativeMobile = false;
	private sessionGeneration = 0;
	private openGeneration = 0;
	private readonly pendingEnsures = new Map<string, Promise<Leaf>>();
	private readonly failedTypes = new Set<string>();

	constructor(private readonly options: KnomoSidePanelControllerOptions<Leaf>) {}

	isPanelUnavailable(type: string): boolean {
		return this.failedTypes.has(type);
	}

	isDisposed(): boolean {
		return this.disposed;
	}

	getOpenGeneration(): number {
		return this.openGeneration;
	}

	/**
	 * 响应布局就绪、主页面切换或原生界面开关变化。
	 * 仅在实际进入 Knomo（冷启动恢复前台、从其他主页面进入、或当前 Knomo 切入原生手机布局）时补齐缺失面板。
	 */
	syncWorkspaceState(activeLeafOverride?: Leaf | null): void {
		if (this.disposed || !this.options.isLayoutReady()) return;
		const nativeMobile = this.options.isNativeMobile();
		const wasNativeMobile = this.lastNativeMobile;
		this.lastNativeMobile = nativeMobile;

		const initialSync = !this.hasSyncedOnce;
		this.hasSyncedOnce = true;
		const previousSession = this.inKnomoSession;
		const activeLeaf = activeLeafOverride !== undefined ? activeLeafOverride : this.options.getActiveLeaf();
		const nextSession = this.resolveKnomoSession(activeLeaf, previousSession, initialSync);
		this.inKnomoSession = nextSession;

		if (!nextSession || !nativeMobile) {
			if (previousSession && !nextSession) {
				this.sessionGeneration += 1;
			} else if (wasNativeMobile && !nativeMobile) {
				this.sessionGeneration += 1;
				this.clearFailedPanels();
			}
			return;
		}

		const enteredKnomo = !previousSession && nextSession;
		const enteredNativeLayout = !wasNativeMobile && nativeMobile;
		if (!enteredKnomo && !enteredNativeLayout) {
			return;
		}

		this.sessionGeneration += 1;
		const generation = this.sessionGeneration;
		for (const panel of this.options.panels) {
			void this.mountPanelIfMissing(panel, generation);
		}
	}

	/** 主动打开目标侧栏面板（命令触发）：复用或补建并等待 revealLeaf 完成。 */
	async openPanel(type: string, side: Side, isOriginCurrent: () => boolean = () => true): Promise<Leaf | null> {
		if (this.disposed || !this.options.isLayoutReady()) return null;
		const request = ++this.openGeneration;
		const isCurrent = () => !this.disposed && request === this.openGeneration && isOriginCurrent();
		try {
			const leaf = await this.getOrCreateSideLeaf(type, side);
			if (!isCurrent()) return null;
			await this.options.revealLeaf(leaf);
			if (!isCurrent()) return null;
			this.markPanelAvailable(type);
			return leaf;
		} catch (error) {
			if (isCurrent()) {
				this.markPanelFailed(type, error);
			}
			return null;
		}
	}

	dispose(): void {
		this.disposed = true;
		this.hasSyncedOnce = false;
		this.sessionGeneration += 1;
		this.openGeneration += 1;
		this.inKnomoSession = false;
		this.lastNativeMobile = false;
		this.pendingEnsures.clear();
		this.failedTypes.clear();
	}

	private resolveKnomoSession(activeLeaf: Leaf | null, previousSession: boolean, initialSync: boolean): boolean {
		if (activeLeaf !== null) {
			if (this.options.isSidePanelLeaf(activeLeaf)) {
				// 打开或关闭抽屉、在侧栏切换面板时，仍以主工作区页面为准；已处于普通笔记会话时不被侧栏误拉回 Knomo。
				return (previousSession || initialSync) && this.options.hasVisibleKnomoMainLeaf();
			}
			return this.options.isKnomoMainLeaf(activeLeaf);
		}
		return (previousSession || initialSync) && this.options.hasVisibleKnomoMainLeaf();
	}

	private async mountPanelIfMissing(panel: SidePanelSpec, generation: number): Promise<void> {
		const existing = this.options.getLeavesOfType(panel.type);
		if (existing.length > 0) {
			this.markPanelAvailable(panel.type);
			return;
		}
		try {
			await this.getOrCreateSideLeaf(panel.type, panel.side);
			if (this.disposed || generation !== this.sessionGeneration || !this.inKnomoSession || !this.options.isNativeMobile()) {
				return;
			}
			this.markPanelAvailable(panel.type);
		} catch (error) {
			if (this.disposed || generation !== this.sessionGeneration || !this.inKnomoSession || !this.options.isNativeMobile()) {
				return;
			}
			this.markPanelFailed(panel.type, error);
		}
	}

	private getOrCreateSideLeaf(type: string, side: Side): Promise<Leaf> {
		const existing = this.options.getLeavesOfType(type);
		if (existing.length > 0) {
			return Promise.resolve(existing[0]);
		}
		const pending = this.pendingEnsures.get(type);
		if (pending !== undefined) {
			return pending;
		}
		const task = Promise.resolve().then(() => this.options.ensureSideLeaf(type, side)).finally(() => {
			if (this.pendingEnsures.get(type) === task) {
				this.pendingEnsures.delete(type);
			}
		});
		this.pendingEnsures.set(type, task);
		return task;
	}

	markPanelAvailable(type: string): void {
		this.failedTypes.delete(type);
	}

	private markPanelFailed(type: string, error: unknown): void {
		this.failedTypes.add(type);
		this.options.onMountFailed?.(type, error);
	}

	private clearFailedPanels(): void {
		this.failedTypes.clear();
	}
}

export function getSideSplitForLeaf(workspace: Workspace, leaf: WorkspaceLeaf): WorkspaceSidedock | WorkspaceMobileDrawer | null {
	const leftSplit = workspace.leftSplit;
	const rightSplit = workspace.rightSplit;
	let current: WorkspaceItem | null = leaf;
	const visited = new Set<WorkspaceItem>();
	while (current !== null && !visited.has(current)) {
		visited.add(current);
		if (current === leftSplit) return leftSplit;
		if (current === rightSplit) return rightSplit;
		current = (current as { parent?: WorkspaceItem | null }).parent ?? null;
	}
	const root = typeof leaf.getRoot === "function" ? leaf.getRoot() : null;
	if (root === leftSplit) return leftSplit;
	if (root === rightSplit) return rightSplit;
	return null;
}

export function isWorkspaceSidePanelLeaf(workspace: Workspace, leaf: WorkspaceLeaf): boolean {
	return getSideSplitForLeaf(workspace, leaf) !== null;
}

export function isWorkspaceKnomoMainLeaf(workspace: Workspace, leaf: WorkspaceLeaf): boolean {
	if (isWorkspaceSidePanelLeaf(workspace, leaf)) return false;
	if (typeof leaf.view?.getViewType === "function" && leaf.view.getViewType() === KNOMO_VIEW_TYPE) {
		return true;
	}
	return typeof leaf.getViewState === "function" && leaf.getViewState().type === KNOMO_VIEW_TYPE;
}

function isOverlaySideDrawer(split: SideSplitLike | null, doc: Document | null | undefined): boolean {
	if (!Platform.isMobile || split === null || typeof split.collapse !== "function") {
		return false;
	}
	if (typeof WorkspaceMobileDrawer === "function" && split instanceof WorkspaceMobileDrawer) {
		return true;
	}
	const bodyClasses = doc?.body?.classList;
	if (bodyClasses?.contains("is-sidebar-web-view")) {
		return true;
	}
	if (bodyClasses?.contains("is-tablet")) {
		return false;
	}
	return true;
}

/** 仅在发起操作的面板确实位于覆盖式抽屉时收起该侧抽屉，换边后仍收起实际所在侧。 */
export function collapseOverlayDrawerForLeaf(
	workspace: Workspace,
	leaf: WorkspaceLeaf,
	doc: Document | null | undefined,
): boolean {
	const split = getSideSplitForLeaf(workspace, leaf);
	if (!isOverlaySideDrawer(split, doc)) {
		return false;
	}
	if (split && !split.collapsed) {
		split.collapse();
		return true;
	}
	return false;
}

/**
 * 固定打开左边侧边栏：
 * - 若目标导航面板已位于左侧，直接 revealLeaf 展开并激活，成功后通知清除失败状态；
 * - 若尚未挂载导航面板，通过控制器在左侧补建并展开；
 * - 若用户已将导航面板移至右侧，不误跳右侧，直接展开宿主 leftSplit；
 * - 被取消或失效时返回 "cancelled"（不回退），均不可用时返回 "unavailable"，由调用方决定是否降级回内部侧栏。
 */
export async function openFixedLeftSidebar(
	workspace: Workspace,
	navigatorType: string,
	openPanel?: (type: string, side: Side) => Promise<WorkspaceLeaf | null>,
	isCurrent: () => boolean = () => true,
	onLeftLeafRevealed?: () => void,
): Promise<OpenFixedLeftSidebarResult> {
	if (!isCurrent()) return "cancelled";
	const leftSplit = workspace.leftSplit as SideSplitLike | null | undefined;
	const leaves = typeof workspace.getLeavesOfType === "function"
		? workspace.getLeavesOfType(navigatorType)
		: [];
	const leftLeaf = leftSplit != null
		? (leaves.find((leaf) => getSideSplitForLeaf(workspace, leaf) === leftSplit) ?? null)
		: null;
	if (leftLeaf !== null) {
		try {
			await workspace.revealLeaf(leftLeaf);
			if (!isCurrent()) return "cancelled";
			onLeftLeafRevealed?.();
			return "opened";
		} catch {
			if (!isCurrent()) return "cancelled";
			// 揭示失败且当前仍有效时继续尝试直接展开左侧边栏
		}
	} else if (leaves.length === 0 && openPanel) {
		try {
			const opened = await openPanel(navigatorType, "left");
			if (!isCurrent()) return "cancelled";
			if (opened !== null) {
				return "opened";
			}
		} catch {
			if (!isCurrent()) return "cancelled";
			// 挂载失败且当前仍有效时尝试直接展开左侧边栏
		}
	}
	if (!isCurrent()) return "cancelled";
	if (leftSplit && typeof leftSplit.expand === "function") {
		leftSplit.expand();
		return "opened";
	}
	return "unavailable";
}
