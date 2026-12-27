import { TFolder, type App, type TFile } from "obsidian";
import { favoriteLocation, type FavoriteCollection, type FavoriteItem } from "../types/favorite";
import { assertVaultPath } from "./TrashSnapshotStore";
import { ensureFolder, getParentFolderPath, isVaultFile } from "../utils/vault";
import { logContinuationFailure } from "../utils/continuationDiagnostics";

const FILE_NAME = "knomo-favorite.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
type WorkingCopy = { path: string; file: TFile; text: string; data: FavoriteCollection };
type StoreState = { status: "loading" | "error"; path: string | null }
	| { status: "ready"; path: string; copy: WorkingCopy | null };
export type FavoriteSelection = { readonly path: string; readonly file: TFile | null; readonly collectionId: string | null };
export type FavoriteRelocation = { existing?: true; sourcePath?: string; error?: string };
type FileEvent = "create" | "modify" | "delete" | "rename";
type ActiveRelocation = { source: string; target: string; changed: boolean; sourceSelection?: FavoriteSelection };

export class FavoriteSelectionChangedError extends Error {}
export class FavoriteUnavailableError extends Error {
	constructor(message: string, readonly cause?: unknown) { super(message); }
}
export class FavoriteStore {
	private state: StoreState = { status: "loading", path: null };
	private readonly listeners = new Set<(keepAnchorTracking: boolean) => void>();
	private queue: Promise<unknown> = Promise.resolve();
	private selection: FavoriteSelection | null = null;
	private readRevision = 0;
	private locationRevision = 0;
	private closed = false;
	private refreshPending?: Promise<void>;
	private refreshNeeded = false;
	private started = false;
	private relocation?: ActiveRelocation;

	constructor(private readonly app: App, private readonly getFolder: () => string,
		private readonly isReady = () => app.workspace.layoutReady) {}

	getState(): StoreState { return this.state; }
	get identity(): FavoriteSelection | undefined { return this.selection ?? undefined; }
	subscribe(listener: (keepAnchorTracking: boolean) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
	dispose(): void {
		this.closed = true;
		this.selection = null;
		this.listeners.clear();
	}

	retry(force = true): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (!force) {
			if (this.refreshPending) return this.refreshPending;
			if (this.isCurrent() && this.state.status === "ready") return Promise.resolve();
		}
		this.started = true;
		this.refreshNeeded = true;
		return this.refreshPending ??= this.serial(async () => {
			try { if (this.refreshNeeded) await this.reload(); }
			finally { this.refreshPending = undefined; }
		});
	}

	configurationChanged(): void {
		this.locationRevision++;
		this.invalidateSelection(this.currentPath());
		if (this.started) void this.retry();
	}

	fileChanged(path: string, event: FileEvent = "modify", oldPath?: string): void {
		if (this.closed || !this.started) return;
		const touches = (current: string) => within(current, path) || oldPath !== undefined && within(current, oldPath);
		const move = this.relocation;
		// 目标的 create 可能来自本次复制。后续用创建所得的文件对象和字节确认目标。
		if (move && (touches(move.source) || (event !== "create" && touches(move.target)))) move.changed = true;
		const configured = this.currentPath();
		if (!configured || !touches(configured)) return;
		if (event === "delete" || event === "rename") {
			this.locationRevision++;
			this.invalidateSelection(configured);
		} else {
			this.readRevision++;
			this.isCurrent();
		}
		void this.retry();
	}

	select(): FavoriteSelection | undefined {
		return this.isReady() && this.isCurrent() && this.state.status === "ready" ? this.identity : undefined;
	}

	isCurrent(): boolean {
		if (this.closed) return false;
		const path = this.currentPath();
		const selected = this.selection;
		if (path === this.state.path && (!selected || this.app.vault.getAbstractFileByPath(selected.path) === selected.file
			&& (!selected.file || selected.file.path === selected.path))) return true;
		if (path !== this.state.path) this.locationRevision++;
		this.invalidateSelection(path);
		if (this.started) void this.retry();
		return false;
	}

	private assertSelection(selection: FavoriteSelection): void {
		if (!this.isReady() || !this.isCurrent() || selection !== this.selection || this.state.status === "error") {
			throw new FavoriteSelectionChangedError("Favorites selection changed.");
		}
	}

	run<T>(action: (selection: FavoriteSelection) => Promise<T>, selection = this.select()): Promise<T> {
		return this.serial(async () => {
			try {
				if (!selection) throw new FavoriteUnavailableError("Favorites file unavailable.");
				this.assertSelection(selection);
				return await action(selection);
			} catch (error) {
				if (error instanceof FavoriteUnavailableError || error instanceof FavoriteSelectionChangedError) await this.reload();
				throw error;
			}
		});
	}

	// 拾星会写 Daily 锚点，因此先确认菜单绑定的拾星文件仍可用。
	async guardAnchor(selection: FavoriteSelection): Promise<() => void> {
		const revision = this.readRevision;
		const guard = () => {
			this.assertSelection(selection);
			if (revision !== this.readRevision) throw new FavoriteSelectionChangedError("Favorites changed while preparing the anchor.");
		};
		const copy = await this.inspect(selection.path);
		guard();
		if ((copy?.file ?? null) !== selection.file || (copy?.data.collectionId ?? null) !== selection.collectionId) {
			throw new FavoriteSelectionChangedError("Favorites selection changed.");
		}
		return guard;
	}

	async prepareCreation(selection: FavoriteSelection): Promise<void> {
		if (!selection.file) await this.prepareDestination(selection.path, () => this.assertSelection(selection));
	}

	async commit(selection: FavoriteSelection, update: (items: FavoriteItem[]) => FavoriteItem[],
		guard?: () => void): Promise<void> {
		this.assertSelection(selection);
		const { path } = selection;
		const locationRevision = this.locationRevision;
		let file = selection.file;
		let expected: string | undefined;
		try {
			if (file) {
				await this.app.vault.process(file, text => {
					this.assertSelection(selection);
					guard?.();
					const current = parseWorkingCopy(text, path);
					if (current.collectionId !== selection.collectionId) throw new FavoriteSelectionChangedError("Favorites collection changed.");
					const items = update(current.items);
					return expected = items === current.items ? text : encode({ ...current, items });
				});
			} else {
				guard?.();
				this.assertDestinationLoaded(path);
				expected = encode({ kind: "knomo-favorite", version: 1, collectionId: crypto.randomUUID(), items: update([]) });
				file = await this.app.vault.create(path, expected);
			}
		} catch (error) {
			if (expected === undefined) throw error;
			this.report("write", error);
		}
		// 即使宿主报告写入失败，也只重读当前路径来确认本次结果。
		await this.reload();
		const actual = this.state.status === "ready" ? this.state.copy : null;
		if (!actual || actual.path !== path || actual.file !== file || locationRevision !== this.locationRevision
			|| !this.isReady() || !this.isCurrent() || expected === undefined
			|| (actual.text !== expected && JSON.stringify(actual.data) !== JSON.stringify(parseFavoriteCollection(expected)))) {
			throw new Error("Favorites write could not be confirmed.");
		}
	}

	relocate(newFolder: string, saveSettings: () => Promise<void>): Promise<FavoriteRelocation> {
		this.started = true;
		return this.serial(async () => {
			const oldPath = this.currentPath();
			const oldLocation = this.locationRevision;
			const result: FavoriteRelocation = {};
			let target: WorkingCopy | null = null;
			let source: WorkingCopy | null = null;
			let confirmedCopy: WorkingCopy | undefined;
			const fail = (error: unknown) => {
				delete result.existing;
				result.error = String(error);
				this.report("relocate", error);
			};
			try {
				const path = this.pathFor(newFolder);
				if (oldPath && oldPath !== path) {
					target = await this.inspect(path);
					if (target) result.existing = true;
					else {
						const move: ActiveRelocation = this.relocation = { source: oldPath, target: path, changed: false };
						const guard = () => this.assertRelocation(oldPath, oldLocation, move.changed);
						guard();
						source = await this.inspect(oldPath);
						if (source) {
							await this.prepareDestination(path, guard);
							const checkSource = await this.verifyCopy(source);
							guard();
							checkSource();
							this.assertDestinationLoaded(path);
							const file = await this.app.vault.create(path, source.text);
							const destination = { ...source, path, file };
							const checkTarget = await this.verifyCopy(destination);
							guard();
							checkSource();
							checkTarget();
							target = destination;
							const selection = this.selection;
							if (selection?.path === source.path && selection.file === source.file && selection.collectionId === source.data.collectionId) {
								move.sourceSelection = selection;
							}
						}
					}
				}
			} catch (error) {
				fail(error);
			}
			try {
				await saveSettings();
				if (source && target) {
					try {
						const revision = this.locationRevision;
						const checkTarget = await this.verifyCopy(target);
						const checkSource = await this.verifyCopy(source);
						this.assertRelocation(target.path, revision, this.relocation?.changed);
						checkTarget();
						checkSource();
						await this.app.fileManager.trashFile(source.file);
						await this.assertVacant(source.path);
						if (this.relocation?.sourceSelection) confirmedCopy = target;
					} catch (error) { fail(error); }
				}
			} finally {
				this.relocation = undefined;
				await this.reload(confirmedCopy);
			}
			if (target && !result.error) {
				const active = this.state.status === "ready" ? this.state.copy : null;
				if (!active || active.path !== target.path || (source && (active.file !== target.file || active.text !== target.text))) {
					fail(new Error("Favorites destination could not be confirmed after relocation."));
				}
			}
			if (oldPath && oldPath !== this.currentPath() && isVaultFile(this.app.vault.getAbstractFileByPath(oldPath))) {
				result.sourcePath = oldPath;
			}
			return result;
		});
	}

	private assertRelocation(path: string, revision: number, changed = false): void {
		if (this.closed || !this.isReady() || path !== this.currentPath() || revision !== this.locationRevision || changed) {
			throw new FavoriteSelectionChangedError("Favorites changed during relocation.");
		}
	}

	private async verifyCopy({ path, file, text }: WorkingCopy): Promise<() => void> {
		const { ctime, mtime, size } = file.stat;
		const check = () => {
			if (!this.isFile(file, path) || file.stat.ctime !== ctime || file.stat.mtime !== mtime || file.stat.size !== size) {
				throw new FavoriteSelectionChangedError("Favorites changed during relocation.");
			}
		};
		check();
		if (await this.app.vault.read(file) !== text) throw new FavoriteSelectionChangedError("Favorites changed during relocation.");
		check();
		return check;
	}

	private async reload(confirmedCopy?: WorkingCopy): Promise<void> {
		while (!this.closed) {
			this.refreshNeeded = false;
			const revision = this.readRevision;
			const path = this.currentPath();
			if (!this.isReady()) { this.publish({ status: "loading", path }); return; }
			try {
				if (!path) throw new FavoriteUnavailableError("Favorites path or settings unavailable.");
				const copy = await this.inspect(path);
				if (this.closed) return;
				if (revision !== this.readRevision || path !== this.currentPath()) continue;
				if (!this.isReady()) { this.publish({ status: "loading", path }); return; }
				const previous = this.selection;
				const file = copy?.file ?? null;
				const collectionId = copy?.data.collectionId ?? null;
				const selection = previous?.path === path && previous.file === file && previous.collectionId === collectionId
					? previous : { path, file, collectionId };
				const keepAnchorTracking = !!confirmedCopy && confirmedCopy.path === path
					&& copy?.file === confirmedCopy.file && copy.text === confirmedCopy.text;
				this.publish({ status: "ready", path, copy }, selection, keepAnchorTracking);
			} catch (error) {
				if (revision !== this.readRevision || path !== this.currentPath()) continue;
				const selection = path !== null && this.selection?.path === path
					&& this.app.vault.getAbstractFileByPath(path) === this.selection.file ? this.selection : null;
				this.publish({ status: "error", path }, selection);
				this.report("read", error);
			}
			return;
		}
	}

	private async inspect(path: string): Promise<WorkingCopy | null> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (isVaultFile(file)) {
			let text: string;
			try { text = await this.app.vault.read(file); }
			catch (error) { throw new FavoriteUnavailableError("Cannot read Favorites file at " + path, error); }
			if (!this.isFile(file, path)) throw new FavoriteSelectionChangedError("Favorites file moved.");
			return { path, file, text, data: parseWorkingCopy(text, path) };
		}
		await this.assertVacant(path);
		return null;
	}

	private async prepareDestination(path: string, guard: () => void): Promise<void> {
		guard();
		const parent = getParentFolderPath(path);
		try { if (parent) await ensureFolder(this.app, parent); }
		catch (error) { throw new FavoriteUnavailableError("Cannot prepare Favorites folder: " + parent, error); }
		await this.assertVacant(path);
		guard();
	}

	private async assertVacant(path: string): Promise<void> {
		const vault = this.app.vault;
		if (vault.getAbstractFileByPath(path)) throw new FavoriteSelectionChangedError("Favorites path is occupied: " + path);
		for (const parent of parents(path)) {
			const file = vault.getAbstractFileByPath(parent);
			if (!(file instanceof TFolder) && (file || await this.existsOnDisk(parent))) {
				throw new FavoriteUnavailableError("Favorites folder unavailable: " + parent);
			}
		}
		if (await this.existsOnDisk(path)) throw new FavoriteUnavailableError("Favorites path is not vacant: " + path);
		if (vault.getAbstractFileByPath(path)) throw new FavoriteSelectionChangedError("Favorites selection changed.");
	}

	private async existsOnDisk(path: string): Promise<boolean> {
		try { return await this.app.vault.adapter.exists(path); }
		catch (error) { throw new FavoriteUnavailableError("Cannot check Favorites path: " + path, error); }
	}

	private assertDestinationLoaded(path: string): void {
		if (this.app.vault.getAbstractFileByPath(path)) throw new FavoriteSelectionChangedError("Favorites selection changed.");
		const parent = getParentFolderPath(path);
		if (parent && !(this.app.vault.getAbstractFileByPath(parent) instanceof TFolder)) {
			throw new FavoriteUnavailableError("Favorites folder unavailable: " + parent);
		}
	}

	private currentPath(): string | null {
		try { return this.pathFor(this.getFolder()); }
		catch { return null; }
	}

	private pathFor(folder: string): string {
		const path = folder ? folder + "/" + FILE_NAME : FILE_NAME;
		assertVaultPath(path);
		const configDir = this.app.vault.configDir;
		if ((configDir && within(path.toLowerCase(), configDir.toLowerCase()))
			|| folder.split("/").some(part => /^(?:\.trash|\.obsidian|_knomo-system)$/iu.test(part))) {
			throw new FavoriteUnavailableError("Invalid Favorites path: " + path);
		}
		return path;
	}

	private isFile(file: TFile, path: string): boolean {
		return file.path === path && this.app.vault.getAbstractFileByPath(path) === file;
	}

	private invalidateSelection(path: string | null): void {
		this.readRevision++;
		const move = this.relocation;
		// 本次复制可接续已确认的锚点线索。旧选择仍随路径失效。
		const keepAnchorTracking = !!move?.sourceSelection && move.sourceSelection === this.selection
			&& !move.changed && move.target === path;
		this.publish({ status: "loading", path }, null, keepAnchorTracking);
	}

	private publish(state: StoreState, selection = this.selection, keepAnchorTracking = false): void {
		const previous = this.state;
		if (this.closed || (this.selection === selection && previous.status === state.status && previous.path === state.path
			&& (previous.status !== "ready" || state.status === "ready" && previous.copy?.text === state.copy?.text))) return;
		this.selection = selection;
		this.state = state;
		for (const listener of this.listeners) {
			try { listener(keepAnchorTracking); } catch (error) { this.report("render", error); }
		}
	}

	private serial<T>(action: () => Promise<T>): Promise<T> {
		const next = this.queue.then(action);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private report(operation: string, error: unknown): void { logContinuationFailure("view", "favorites-" + operation, error); }
}

function parents(path: string): string[] {
	const parts = path.split("/").slice(0, -1);
	return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}
function within(path: string, parent: string): boolean { return path === parent || path.startsWith(parent + "/"); }

function parseWorkingCopy(text: string, path: string): FavoriteCollection {
	try { return parseFavoriteCollection(text); }
	catch (error) { throw new FavoriteUnavailableError("Invalid Favorites file at " + path, error); }
}

function parseFavoriteCollection(text: string): FavoriteCollection {
	const value = JSON.parse(text) as Partial<FavoriteCollection> | null;
	if (!value || value.kind !== "knomo-favorite" || value.version !== 1 || Object.keys(value).length !== 4
		|| typeof value.collectionId !== "string" || !UUID.test(value.collectionId) || !Array.isArray(value.items))
		throw new Error("Invalid Favorites collection.");
	const ids = new Set<string>();
	const locations = new Set<string>();
	const items = value.items.map(item => {
		if (!item || Object.keys(item).length !== 5 || typeof item.favoriteId !== "string" || !UUID.test(item.favoriteId)
			|| typeof item.sourcePath !== "string" || !item.sourcePath.endsWith(".md")
			|| typeof item.blockId !== "string" || !/^[A-Za-z0-9-]+$/u.test(item.blockId)
			|| typeof item.memoTime !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/u.test(item.memoTime)
			|| typeof item.starredAt !== "string" || !Number.isFinite(Date.parse(item.starredAt))
			|| new Date(item.starredAt).toISOString() !== item.starredAt) throw new Error("Invalid Favorites item.");
		assertVaultPath(item.sourcePath);
		const id = item.favoriteId.toLowerCase();
		const location = favoriteLocation(item.sourcePath, item.blockId);
		if (ids.has(id) || locations.has(location)) throw new Error("Duplicate Favorites item.");
		ids.add(id);
		locations.add(location);
		const { favoriteId, sourcePath, blockId, memoTime, starredAt } = item;
		return { favoriteId, sourcePath, blockId, memoTime, starredAt };
	});
	return { kind: value.kind, version: value.version, collectionId: value.collectionId, items };
}

function encode(data: FavoriteCollection): string {
	const text = JSON.stringify(data, null, 2) + "\n";
	parseFavoriteCollection(text);
	return text;
}
