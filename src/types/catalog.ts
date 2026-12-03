import type { MemoImageRef, MemoLinkRef } from "./memo";
import type { SearchDate } from "./search";
import type { CatalogFileRelations } from "./memoRelations";

export type CatalogCoverageKind = "partial" | "complete" | "rebuilding";
export type CatalogFeedCoverage = "recent" | "full";

export interface CatalogFeedInventory {
	coverage: CatalogFeedCoverage;
	fromDate: string | null;
	isCurrent: () => boolean;
	isOutsideRecent: (path: string) => boolean;
}

export interface CatalogFeedFileWindow {
	olderPageBoundary?: string;
	containsPath: (path: string) => boolean;
}

export type CatalogStoreLifecycleState = "opening" | "ready" | "degraded" | "retrying" | "read-only" | "rebuilding";
export type CatalogPostingKind = "tag" | "search" | "link" | "image" | "task" | "timeBuoy" | "reference";

export interface MemoTaskRef {
	taskIndex: number;
	lineOffset: number;
	marker: string;
	text: string;
}

// 句柄只授权指定 Daily revision 内的 occurrence；revision 变化后必须重新选择，不能按行号或 hash 换目标。
export interface ObservationHandle {
	sourcePath: string;
	sourceRevision: string;
	startLine: number;
	endLine: number;
	rawBlockHash: string;
}

export function sameObservationHandle(left: ObservationHandle, right: ObservationHandle): boolean {
	return left.sourcePath === right.sourcePath && left.sourceRevision === right.sourceRevision
		&& left.startLine === right.startLine && left.endLine === right.endLine && left.rawBlockHash === right.rawBlockHash;
}

export function catalogObservationKey(handle: Pick<ObservationHandle, "sourcePath" | "startLine">): string {
	return handle.sourcePath + "\0" + String(handle.startLine).padStart(10, "0");
}

// 当前 raw block（LF 规范化）的临时源范围，不是永久身份或写入权限。
export interface MemoBlockAnchor {
	blockId: string;
	kind: "header" | "paragraph" | "body";
	from: number;
	to: number;
	trailingWhitespace: string;
}

// Observation 只描述当前 Daily 字节，不承担身份职责。
export interface MemoObservation extends ObservationHandle {
	// 关系查询优先使用 Memo 级锚点；缺失时兼容末行合法段落/列表项锚点，不改变原生引用或写权限。
	relationBlockId?: string | null;
	occurrenceIndex: number;
	occurrenceCount: number;
	logicalDate: string;
	section: string | null;
	time: string;
	content: string;
	contentHash: string;
	existingBlockId: string | null;
	blockAnchor?: MemoBlockAnchor | null;
	tags: string[];
	links: MemoLinkRef[];
	images: MemoImageRef[];
	tasks: MemoTaskRef[];
	timeBuoyDates: string[];
}

export interface MarkdownCapabilities {
	view: true;
	create: true;
	edit: true;
	task: true;
	copy: true;
	move: true;
	remove: true;
	openDaily: true;
	openLinks: true;
	openImages: true;
	explicitBlockReference: true;
}

export type CatalogCapabilityCoverage = "complete" | "partial";

export interface CatalogCapabilities {
	browse: CatalogCapabilityCoverage;
	search: CatalogCapabilityCoverage;
	stats: CatalogCapabilityCoverage;
	shuffle: CatalogCapabilityCoverage;
	random: CatalogCapabilityCoverage;
	timeBuoy: CatalogCapabilityCoverage;
	fullHistory: CatalogCapabilityCoverage;
}

export interface ResolvedMemoCapabilities {
	markdown: MarkdownCapabilities;
}

export interface MemoCapabilities {
	markdown: MarkdownCapabilities;
	catalog: CatalogCapabilities;
}

export interface CatalogObservation extends MemoObservation {
	observationKey: string;
	createdAtKey: string;
	// 分段可读正文；排除区形成不可跨越边界，旧缓存缺少此字段时不能用于新文字搜索。
	searchBody: string[];
	searchTokens: string[];
	tagKeys: string[];
	linkTargets: string[];
	imagePaths: string[];
	explicitReferenceTargets: string[];
	hasLink: 0 | 1;
	hasImage: 0 | 1;
	hasTask: 0 | 1;
	hasTimeBuoy: 0 | 1;
}

export interface CatalogFileHeader {
	sourcePath: string;
	sourceRevision: string;
	logicalDate: string;
	mtime: number;
	size: number;
	parserVersion: number;
	settingsFingerprint: string;
	observationCount: number;
	auditedAt: number;
}

export interface CatalogFileRecord extends CatalogFileHeader {
	relations?: CatalogFileRelations;
	observationKeys?: string[];
}

export interface CatalogFileAggregate {
	sourcePath: string;
	logicalDate: string;
	memoCount: number;
	tagCount: number;
	linkCount: number;
	imageCount: number;
	taskCount: number;
	timeBuoyCount: number;
	explicitReferenceCount: number;
	explicitReferenceMemoCount: number;
	explicitReferenceTargets: string[];
	wordCount: number;
	imageMemoCount: number;
	taggedMemoCount: number;
	untaggedMemoCount: number;
	hourCounts: number[];
	tagMemoCounts: Record<string, number>;
	tagSubtreeMemoCounts: Record<string, number>;
	tagDisplayNames: Record<string, string>;
}

export interface CatalogDailyAggregate {
	logicalDate: string;
	memoCount: number;
	tagCount: number;
	linkCount: number;
	imageCount: number;
	taskCount: number;
	timeBuoyCount: number;
	explicitReferenceCount: number;
	explicitReferenceMemoCount: number;
	explicitReferenceTargets: string[];
	wordCount: number;
	imageMemoCount: number;
	taggedMemoCount: number;
	untaggedMemoCount: number;
	hourCounts: number[];
	tagMemoCounts: Record<string, number>;
	tagSubtreeMemoCounts: Record<string, number>;
	tagDisplayNames: Record<string, string>;
}

export interface CatalogCoverage {
	kind: CatalogCoverageKind;
	/** false 表示本地扫描已可用，但当前配置尚不能证明扫描范围完整。 */
	configurationComplete?: boolean;
	coveredFromDate: string | null;
	pendingFileCount: number;
	coveredFileCount: number;
	totalFileCount: number;
}

export interface CatalogRefreshResult {
	scannedFiles: number;
	created: number;
	updated: number;
	deleted: number;
	skipped: number;
	failed: number;
	errors: string[];
}

export interface CatalogStoreLifecycle {
	state: CatalogStoreLifecycleState;
	persistent: boolean;
	writable: boolean;
	reason: string | null;
}

export interface CatalogCheckpoint {
	settingsFingerprint: string;
	parserVersion: number;
	pendingPaths: string[];
	fullAudit: boolean;
	completedFileCount: number;
	totalFileCount: number;
	startedAt: number;
	updatedAt: number;
}

export interface CatalogCursor {
	catalogRevision: number;
	storeGeneration?: string;
	createdAtKey: string;
	observationKey: string;
}

export interface CatalogQuery {
	text?: string;
	textTerms?: readonly string[];
	searchDate?: SearchDate;
	matchNone?: boolean;
	hasReference?: boolean;
	// 由 CatalogReadService 按当前关系快照转换为 observationKeys，不持久化。
	hasReferrers?: true;
	observationKeys?: readonly string[];
	tags?: string[];
	// 完整标签直接标注；多个 key 取交集，不扩展下级。
	exactTags?: string[];
	linkTarget?: string;
	hasLink?: boolean;
	imagePath?: string;
	hasImage?: boolean;
	hasTask?: boolean;
	hasTag?: boolean;
	hasTimeBuoy?: boolean;
	timeBuoyDate?: string;
	explicitReferenceTarget?: string;
	fromDate?: string;
	toDate?: string;
	monthDay?: string;
	excludeDate?: string;
	dayOfMonth?: string;
	hour?: number;
	logicalDates?: readonly string[];
	sourcePaths?: readonly string[];
	limit: number;
	cursor?: CatalogCursor | null;
}

export type CatalogQueryFilter = Omit<CatalogQuery, "limit" | "cursor">;

export interface CatalogQueryCountResult {
	count: number;
	catalogRevision: number;
	coverage: CatalogCoverage;
	lifecycle: CatalogStoreLifecycle;
}

export interface CatalogQueryMetrics {
	cursorReads: number;
	observationsRead: number;
	returned: number;
}

export interface CatalogQueryPage {
	items: CatalogObservation[];
	nextCursor: CatalogCursor | null;
	catalogRevision: number;
	coverage: CatalogCoverage;
	lifecycle: CatalogStoreLifecycle;
	metrics: CatalogQueryMetrics;
	invalidated: boolean;
}

export interface CatalogFilePartition {
	file: CatalogFileRecord;
	observations: CatalogObservation[];
	aggregate: CatalogFileAggregate;
}

// 同一 Catalog revision 中一个 Daily 文件的完整 observation 集合。
export interface CatalogFileRevisionBatch<TObservation extends MemoObservation = CatalogObservation> {
	file: CatalogFileRecord;
	observations: readonly TObservation[];
	catalogRevision: number;
}

export interface CatalogInventoryEntry {
	// 路径暂未通过 Vault 清点，保留旧分区及所属月份。
	unconfirmed?: true;
	sourcePath: string;
	logicalDate: string;
	mtime: number;
	size: number;
}

export interface ResolvedMemo {
	kind: "observation";
	observation: MemoObservation;
	capabilities: ResolvedMemoCapabilities;
}
// 单次聚合读取的正文派生数据与元信息；失效结果不得用于侧栏提交。
export interface CatalogAggregateSnapshot {
	aggregates: CatalogDailyAggregate[];
	catalogRevision: number;
	coverage: CatalogCoverage;
	lifecycle: CatalogStoreLifecycle;
	invalidated: boolean;
}

// 一批本地查找键的有序读取；缺失项保留 null，不以新 occurrence 替代旧句柄。
export interface CatalogObservationSnapshot {
	observations: Array<CatalogObservation | null>;
	catalogRevision: number;
	coverage: CatalogCoverage;
	lifecycle: CatalogStoreLifecycle;
	storeGeneration: string;
	invalidated: boolean;
}
