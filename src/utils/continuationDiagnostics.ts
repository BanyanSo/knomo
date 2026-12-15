export interface ContinuationFailureDetails {
	operation: string;
	stage: string;
	generation?: number;
	errorType: string;
	errorCount?: number;
}

// 只记录操作、阶段、错误类别与必要计数，避免控制台输出原错误对象、堆栈或原始消息。
export function logContinuationFailure(operation: string, stage: string, error: unknown, generation?: number): void {
	const details: ContinuationFailureDetails = {
		operation,
		stage,
		generation,
		errorType: Array.isArray(error)
			? "Array"
			: error instanceof Error
				? (error.constructor?.name || "Error")
				: typeof error,
	};
	if (Array.isArray(error)) {
		details.errorCount = error.length;
	}
	console.warn("[Knomo] Background continuation failed", details);
}
