import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const SRC_DIR = path.resolve("src");
const ALLOWED_FILES = new Set([
	"src/i18n/zh-CN.ts",
	"src/utils/dailyNotes.ts",
	// Compatibility tags for random revisit filtering are data rules, not UI text.
	"src/utils/randomReunion.ts",
]);
const HAN_TEXT = /[\u3400-\u9FFF\uF900-\uFAFF]/u;

const problems = [];

for (const filePath of listTsFiles(SRC_DIR)) {
	const relativePath = toPosix(path.relative(process.cwd(), filePath));
	if (ALLOWED_FILES.has(relativePath)) {
		continue;
	}
	checkFile(filePath, relativePath);
}

if (problems.length > 0) {
	console.error("Chinese hardcoded text was found outside the i18n allowlist:");
	for (const problem of problems) {
		console.error(`- ${problem.file}:${problem.line}:${problem.character} ${problem.text}`);
	}
	process.exitCode = 1;
}

const chinese = readDictionary("zh-CN.ts", "zhCN");
const english = readDictionary("en.ts", "en", chinese);
for (const [key, template] of chinese) {
	const expected = placeholderNames(template);
	const actual = placeholderNames(english.get(key) ?? "");
	if (expected !== actual) {
		console.error(`Mismatched placeholders for ${key} (${expected || "none"} in zh-CN, ${actual || "none"} in en)`);
		process.exitCode = 1;
	}
}

function placeholderNames(template) {
	return [...new Set(Array.from(template.matchAll(/\{\{(\w+)\}\}/g), match => match[1]))].sort().join(", ");
}

function readDictionary(file, variable, chineseTemplates) {
	const sourceFile = readSourceFile(path.join(SRC_DIR, "i18n", file));
	const declaration = sourceFile.statements.filter(ts.isVariableStatement)
		.flatMap(statement => [...statement.declarationList.declarations])
		.find(({ name }) => ts.isIdentifier(name) && name.text === variable);
	const initializer = declaration?.initializer;
	const object = initializer && ts.isAsExpression(initializer) ? initializer.expression : initializer;
	if (!object || !ts.isObjectLiteralExpression(object)) throw new Error(`Missing translation dictionary in ${file}`);
	const templates = new Map();
	for (const property of object.properties) {
		if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) {
			throw new Error(`Expected a named translation in ${file}`);
		}
		const key = property.name.text;
		const value = property.initializer;
		let template;
		if (ts.isStringLiteralLike(value)) template = value.text;
		else if (ts.isElementAccessExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === "zhCN"
			&& ts.isStringLiteral(value.argumentExpression)) template = chineseTemplates?.get(value.argumentExpression.text);
		if (template === undefined) throw new Error(`Cannot read translation ${key} in ${file}`);
		templates.set(key, template);
	}
	return templates;
}

function readSourceFile(filePath) {
	return ts.createSourceFile(filePath, fs.readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
}

function checkFile(filePath, relativePath) {
	const sourceFile = readSourceFile(filePath);
	const visit = (node) => {
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			reportIfChinese(sourceFile, relativePath, node, node.text);
		} else if (ts.isTemplateExpression(node)) {
			reportIfChinese(sourceFile, relativePath, node.head, node.head.text);
			for (const span of node.templateSpans) {
				reportIfChinese(sourceFile, relativePath, span.literal, span.literal.text);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
}

function reportIfChinese(sourceFile, relativePath, node, text) {
	if (!HAN_TEXT.test(text)) {
		return;
	}
	const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
	problems.push({
		file: relativePath,
		line: position.line + 1,
		character: position.character + 1,
		text: text.replace(/\s+/g, " ").slice(0, 120),
	});
}

function listTsFiles(dirPath) {
	const entries = fs.readdirSync(dirPath, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		const entryPath = path.join(dirPath, entry.name);
		if (entry.isDirectory()) {
			files.push(...listTsFiles(entryPath));
		} else if (entry.isFile() && entry.name.endsWith(".ts")) {
			files.push(entryPath);
		}
	}
	return files;
}

function toPosix(value) {
	return value.split(path.sep).join("/");
}
