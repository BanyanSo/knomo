import { moment as obsidianMoment, normalizePath } from "obsidian";

interface DailyNotesPathConfig {
	folder: string | null;
	format: string;
	template?: string;
}

type DateToken = "year4" | "year2" | "month" | "monthName" | "day" | "ordinal" | "weekYear4" | "weekYear2" | "week" | "weekday";

interface DatePattern {
	regex: RegExp;
	localizedRegex: RegExp;
	tokens: DateToken[];
	complete: boolean;
}

interface FormatToken {
	text: string;
	regex: string;
	dateToken: DateToken | null;
}

interface StrictMomentWithMonth {
	isValid: () => unknown;
	month: () => unknown;
}

interface StrictMomentWithDate {
	isValid: () => unknown;
	toDate: () => unknown;
}

const FORMAT_TOKENS: FormatToken[] = [
	{ text: "GGGG", regex: "(\\d{4})", dateToken: "weekYear4" },
	{ text: "GG", regex: "(\\d{2})", dateToken: "weekYear2" },
	{ text: "YYYY", regex: "(\\d{4})", dateToken: "year4" },
	{ text: "MMMM", regex: "([^/]+?)", dateToken: "monthName" },
	{ text: "MMM", regex: "([^/]+?)", dateToken: "monthName" },
	{ text: "MM", regex: "(0[1-9]|1[0-2])", dateToken: "month" },
	{ text: "Mo", regex: "([1-9]|1[0-2])(?:st|nd|rd|th|月)?", dateToken: "month" },
	{ text: "M", regex: "([1-9]|1[0-2])", dateToken: "month" },
	{ text: "DDDD", regex: "(\\d{3})", dateToken: "ordinal" },
	{ text: "DDD", regex: "(\\d{1,3})", dateToken: "ordinal" },
	{ text: "Do", regex: "([1-9]|[12]\\d|3[01])(?:st|nd|rd|th|日)?", dateToken: "day" },
	{ text: "DD", regex: "(0[1-9]|[12]\\d|3[01])", dateToken: "day" },
	{ text: "D", regex: "([1-9]|[12]\\d|3[01])", dateToken: "day" },
	{ text: "YY", regex: "(\\d{2})", dateToken: "year2" },
	{ text: "dddd", regex: "[^/]+?", dateToken: null },
	{ text: "ddd", regex: "[^/]+?", dateToken: null },
	{ text: "dd", regex: "[^/]+?", dateToken: null },
	{ text: "d", regex: "\\d", dateToken: null },
	{ text: "HH", regex: "\\d{2}", dateToken: null },
	{ text: "H", regex: "\\d{1,2}", dateToken: null },
	{ text: "hh", regex: "\\d{2}", dateToken: null },
	{ text: "h", regex: "\\d{1,2}", dateToken: null },
	{ text: "mm", regex: "\\d{2}", dateToken: null },
	{ text: "m", regex: "\\d{1,2}", dateToken: null },
	{ text: "ss", regex: "\\d{2}", dateToken: null },
	{ text: "s", regex: "\\d{1,2}", dateToken: null },
	{ text: "SSS", regex: "\\d{3}", dateToken: null },
	{ text: "SS", regex: "\\d{2}", dateToken: null },
	{ text: "S", regex: "\\d", dateToken: null },
	{ text: "A", regex: "[^/]+?", dateToken: null },
	{ text: "a", regex: "[^/]+?", dateToken: null },
	{ text: "ZZ", regex: "[+-]\\d{4}", dateToken: null },
	{ text: "Z", regex: "[+-]\\d{2}:?\\d{2}", dateToken: null },
	{ text: "WW", regex: "(\\d{2})", dateToken: "week" },
	{ text: "W", regex: "(\\d{1,2})", dateToken: "week" },
	{ text: "wo", regex: "\\d{1,2}(?:st|nd|rd|th)?", dateToken: null },
	{ text: "w", regex: "\\d{1,2}", dateToken: null },
	{ text: "E", regex: "(\\d)", dateToken: "weekday" },
	{ text: "e", regex: "\\d", dateToken: null },
];

const MONTH_NAMES = new Map<string, number>([
	["january", 1],
	["jan", 1],
	["february", 2],
	["feb", 2],
	["march", 3],
	["mar", 3],
	["april", 4],
	["apr", 4],
	["may", 5],
	["june", 6],
	["jun", 6],
	["july", 7],
	["jul", 7],
	["august", 8],
	["aug", 8],
	["september", 9],
	["sep", 9],
	["sept", 9],
	["october", 10],
	["oct", 10],
	["november", 11],
	["nov", 11],
	["december", 12],
	["dec", 12],
	["一月", 1],
	["二月", 2],
	["三月", 3],
	["四月", 4],
	["五月", 5],
	["六月", 6],
	["七月", 7],
	["八月", 8],
	["九月", 9],
	["十月", 10],
	["十一月", 11],
	["十二月", 12],
]);

export const DAILY_PATH_RULE_VERSION = 3;

export function normalizeDailyFolder(folder: string | null): string {
	return normalizePath(folder ?? "").replace(/^\/+|\/+$/g, "");
}

export function normalizeDailyTemplatePath(template?: string): string | null {
	const path = template?.trim();
	return path ? normalizePath(/\.md$/i.test(path) ? path : path + ".md") : null;
}

const datePatterns = new Map<string, DatePattern>();
let lastRules: { input: string; format: string; locale: string; complete: boolean } | undefined;

export function getDailyPathRules(format: string): { format: string; locale: string; complete: boolean } {
	const locale = obsidianMoment.locale();
	if (lastRules?.input === format && lastRules.locale === locale) return lastRules;
	const expanded = format.replace(/\[[^\]]*\]|\\.|LTS|LT|L{1,4}|l{1,4}/g, token => {
		if (token.startsWith("[") || token.startsWith("\\")) return token;
		return obsidianMoment.localeData().longDateFormat(token as Parameters<ReturnType<typeof obsidianMoment.localeData>["longDateFormat"]>[0]) || token;
	});
	const stem = expanded.replace(/(?:\.md|\[\.md\])$/i, "");
	lastRules = { input: format, format: stem, locale, complete: getDatePattern(stem).complete };
	return lastRules;
}

export function parseDailyNoteDateFromPath(path: string, config: DailyNotesPathConfig): Date | null {
	const normalized = normalizePath(path);
	if (!/\.md$/i.test(normalized) || normalizeDailyTemplatePath(config.template) === normalized) return null;
	const folder = normalizeDailyFolder(config.folder);
	if (folder !== "" && !normalized.startsWith(folder + "/")) return null;
	const rules = getDailyPathRules(config.format);
	if (!rules.complete) return null;
	const pattern = getDatePattern(rules.format);
	const relative = normalized.slice(folder === "" ? 0 : folder.length + 1, -3);
	const stem = folder !== "" && !rules.format.includes("/") ? relative.slice(relative.lastIndexOf("/") + 1) : relative;
	const standard = rules.format === "YYYY-MM-DD" ? pattern.regex.exec(stem) : null;
	if (standard !== null) {
		const year = Number(standard[1]);
		const month = Number(standard[2]) - 1;
		const day = Number(standard[3]);
		const date = calendarDate(year, month, day);
		return date.getMonth() === month && date.getDate() === day ? date : null;
	}

	// 严格 Moment 解析负责本地化字符。匹配字段仅用于确认日期完整且各次出现一致。
	const strictDate = parseDateWithObsidianMoment(stem, rules.format);
	const match = strictDate === null ? pattern.regex.exec(stem)
		: pattern.localizedRegex.exec(obsidianMoment.localeData().preparse(stem));
	if (match === null) return null;
	const fields = new Map<string, number>();
	for (const [index, token] of pattern.tokens.entries()) {
		const raw = match[index + 1];
		const name = token === "year2" || token === "year4" ? "year"
			: token === "weekYear2" || token === "weekYear4" ? "weekYear"
			: token === "monthName" ? "month" : token;
		const value = token === "monthName" ? parseMonthName(raw)
			: token === "year2" || token === "weekYear2" ? obsidianMoment.parseTwoDigitYear(raw) : Number(raw);
		if (value === null || (fields.has(name) && fields.get(name) !== value)) return null;
		fields.set(name, value);
	}

	const year = fields.get("year");
	const month = fields.get("month");
	const day = fields.get("day");
	const ordinal = fields.get("ordinal");
	const weekYear = fields.get("weekYear");
	const week = fields.get("week");
	const weekday = fields.get("weekday");
	let date = strictDate;
	if (date === null && year !== undefined && month !== undefined && day !== undefined) date = calendarDate(year, month - 1, day);
	if (date === null && year !== undefined && ordinal !== undefined) date = calendarDate(year, 0, ordinal);
	if (date === null && weekYear !== undefined && week !== undefined && weekday !== undefined) date = isoWeekDate(weekYear, week, weekday);
	if (date === null || (year !== undefined && date.getFullYear() !== year)
		|| (month !== undefined && date.getMonth() + 1 !== month)
		|| (day !== undefined && date.getDate() !== day)) return null;
	const localDay = +calendarDate(date.getFullYear(), date.getMonth(), date.getDate());
	if (ordinal !== undefined && (ordinal < 1 || +calendarDate(date.getFullYear(), 0, ordinal) !== localDay)) return null;
	if (weekYear !== undefined && week !== undefined && weekday !== undefined
		&& (week < 1 || weekday < 1 || weekday > 7 || +isoWeekDate(weekYear, week, weekday) !== localDay
			|| isoWeekDate(weekYear, week, 4).getFullYear() !== weekYear)) return null;
	return date;
}

function calendarDate(year: number, month: number, day: number): Date {
	const date = new Date(0);
	date.setHours(0, 0, 0, 0);
	date.setFullYear(year, month, day);
	return date;
}

function isoWeekDate(year: number, week: number, weekday: number): Date {
	const january4 = calendarDate(year, 0, 4);
	return calendarDate(year, 0, 4 - (january4.getDay() || 7) + (week - 1) * 7 + weekday);
}

function getDatePattern(format: string): DatePattern {
	const existing = datePatterns.get(format);
	if (existing !== undefined) return existing;
	const pattern = buildDatePattern(format);
	if (datePatterns.size >= 8) datePatterns.clear();
	datePatterns.set(format, pattern);
	return pattern;
}

function buildDatePattern(format: string): DatePattern {
	const tokens: DateToken[] = [];
	let source = "";
	let localizedSource = "";
	const append = (pattern: string, localized = pattern) => {
		source += pattern;
		localizedSource += localized;
	};
	for (let index = 0; index < format.length;) {
		if (format[index] === "[") {
			const endIndex = format.indexOf("]", index + 1);
			if (endIndex !== -1) {
				append(escapeRegExp(format.slice(index + 1, endIndex)));
				index = endIndex + 1;
				continue;
			}
		}
		if (format[index] === "\\" && index + 1 < format.length) {
			append(escapeRegExp(format[index + 1]));
			index += 2;
			continue;
		}
		const token = findFormatToken(format, index);
		if (token !== null) {
			const ordinal = token.text === "Do" || token.text === "Mo";
			append(token.regex, ordinal ? "(\\d{1,2})[^\\d/]*?" : token.regex);
			if (token.dateToken !== null) {
				tokens.push(token.dateToken);
			}
			index += token.text.length;
			continue;
		}
		append(escapeRegExp(format[index]));
		index += 1;
	}
	return {
		localizedRegex: new RegExp("^" + localizedSource + "$"),
		regex: new RegExp(`^${source}$`),
		tokens,
		complete: ((tokens.includes("year4") || tokens.includes("year2"))
			&& (tokens.includes("ordinal") || ((tokens.includes("month") || tokens.includes("monthName")) && tokens.includes("day"))))
			|| ((tokens.includes("weekYear4") || tokens.includes("weekYear2")) && tokens.includes("week") && tokens.includes("weekday")),
	};
}

function findFormatToken(format: string, index: number): FormatToken | null {
	return FORMAT_TOKENS.find((token) => format.startsWith(token.text, index)) ?? null;
}

function parseMonthName(value: string): number | null {
	const normalizedName = value.trim().toLowerCase().replace(/\.$/, "");
	const numericMonth = normalizedName.match(/^(\d{1,2})月$/)?.[1] ?? null;
	if (numericMonth !== null) {
		const parsedMonth = Number(numericMonth);
		return parsedMonth >= 1 && parsedMonth <= 12 ? parsedMonth : null;
	}
	const knownMonth = MONTH_NAMES.get(normalizedName);
	if (knownMonth !== undefined) {
		return knownMonth;
	}
	return parseLocalizedMonthName(value.trim());
}

function parseLocalizedMonthName(value: string): number | null {
	if (typeof obsidianMoment !== "function") {
		return null;
	}
	const parsed = (obsidianMoment as unknown as StrictMomentFactory)(value, ["MMMM", "MMM"], true);
	if (!isStrictMomentWithMonth(parsed)) {
		return null;
	}
	const isValid = parsed.isValid();
	if (typeof isValid !== "boolean" || !isValid) {
		return null;
	}
	const monthIndex = parsed.month();
	if (typeof monthIndex !== "number") {
		return null;
	}
	const month = monthIndex + 1;
	return month >= 1 && month <= 12 ? month : null;
}

type StrictMomentFactory = (input: string, formats: string | string[], strict: boolean) => unknown;

function parseDateWithObsidianMoment(value: string, format: string): Date | null {
	if (typeof obsidianMoment !== "function") {
		return null;
	}
	const parsed = (obsidianMoment as unknown as StrictMomentFactory)(value, format, true);
	if (!isStrictMomentWithDate(parsed)) {
		return null;
	}
	const isValid = parsed.isValid();
	if (typeof isValid !== "boolean" || !isValid) {
		return null;
	}
	const date: unknown = parsed.toDate();
	return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
}

function isStrictMomentWithMonth(value: unknown): value is StrictMomentWithMonth {
	if (!isRecord(value)) {
		return false;
	}
	return isUnknownFunction(value.isValid) && isUnknownFunction(value.month);
}

function isStrictMomentWithDate(value: unknown): value is StrictMomentWithDate {
	if (!isRecord(value)) {
		return false;
	}
	return isUnknownFunction(value.isValid) && isUnknownFunction(value.toDate);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isUnknownFunction(value: unknown): value is () => unknown {
	return typeof value === "function";
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
