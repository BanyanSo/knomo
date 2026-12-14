import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import * as ts from "typescript";

import {
	getCompiledTestFilesForSources,
	getMissingFiles,
	getNodeTestArgs,
	getRunTestSelection,
	getTestRuns,
	prepareTestEnvironment,
} from "../scripts/run-tests";

const runnerPath = require.resolve("../scripts/run-tests");

test("stress suite selects scale checks while all retains every source", () => {
	const sources = ["MemoRelationsUi.test.ts", "Other.test.ts", "runTests.test.ts"];
	assert.deepEqual(getRunTestSelection(sources, ["--suite=stress"]), {
		sourceFileNames: ["MemoRelationsUi.test.ts"], extraNodeTestArgs: ["--test-name-pattern=规模边界"],
	});
	assert.deepEqual(getRunTestSelection(sources, ["--suite=all"]).sourceFileNames, sources);
});

test("Node 与浏览器集合互斥，全量按顺序覆盖两者，显式文件入口保持原选择", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "knomo-browser-selection-"));
	const previousCwd = process.cwd();
	try {
		fs.mkdirSync(path.join(root, "tests"));
		fs.writeFileSync(path.join(root, "tests", "Future.test.ts"), ["test('browser', { skip:", "!process.env.KNOMO_LAYOUT_PLAYWRIGHT }, () => {});"].join(" "));
		fs.writeFileSync(path.join(root, "tests", "Plain.test.ts"), "test('node', () => {});");
		process.chdir(root);
		const sources = ["Plain.test.ts", "Future.test.ts"];
		const node = { sourceFileNames: ["Plain.test.ts"], browser: false };
		const browser = { sourceFileNames: ["Future.test.ts"], browser: true };
		assert.deepEqual(getTestRuns(sources, ["--suite=node"]), [node]);
		assert.deepEqual(getTestRuns(sources, ["--suite=browser"]), [browser]);
		assert.deepEqual(getTestRuns(sources, ["--suite=all"]), [node, browser]);
		assert.deepEqual(getTestRuns(sources, ["--files", ...sources]), [{ sourceFileNames: sources, browser: false }]);
		const targeted = ["--suite=browser", "--test-reporter=dot", "--files", "tests/Future.test.ts"];
		const selection = getRunTestSelection(sources, targeted);
		assert.deepEqual(selection, { sourceFileNames: ["Future.test.ts"], extraNodeTestArgs: ["--test-reporter=dot"] });
		assert.deepEqual(getTestRuns(selection.sourceFileNames, targeted), [browser]);
		assert.throws(() => getTestRuns(sources, targeted), /Not Chromium test files: Plain\.test\.ts/u);
		fs.copyFileSync(path.join("tests", "Future.test.ts"), path.join("tests", "AlsoBrowser.test.ts"));
		const multiple = [...targeted, "AlsoBrowser.test.ts"];
		const multipleSelection = getRunTestSelection([...sources, "AlsoBrowser.test.ts"], multiple);
		assert.deepEqual(getTestRuns(multipleSelection.sourceFileNames, multiple), [{
			sourceFileNames: ["AlsoBrowser.test.ts", "Future.test.ts"], browser: true,
		}]);
	} finally { process.chdir(previousCwd); fs.rmSync(root, { recursive: true, force: true }); }
});

test("全量只执行各文件一次，Node 失败停止，浏览器失败传回退出状态", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "knomo-test-phases-"));
	try {
		const compiled = path.join(root, ".knomo-tests-fixture");
		for (const directory of [path.join(root, "src/assets"), path.join(root, "tests"),
			path.join(compiled, "scripts"), path.join(compiled, "tests/helpers")]) {
			fs.mkdirSync(directory, { recursive: true });
		}
		fs.copyFileSync(runnerPath, path.join(compiled, "scripts/run-tests.js"));
		fs.copyFileSync(path.join(__dirname, "helpers/obsidianStub.js"), path.join(compiled, "tests/helpers/obsidianStub.js"));
		for (const name of ["Banyan-WeChat-Reward.png", "buymeacoffe-code.png", "share-reflection-cover.webp"]) {
			fs.writeFileSync(path.join(root, "src/assets", name), "");
		}
		const playwright = path.join(root, "playwright.cjs");
		fs.writeFileSync(playwright, "exports.chromium = { async launch() { return { async close() {} }; } };");
		for (const [name, browser] of [["Node", false], ["Browser", true]] as const) {
			const marker = browser ? ["skip:", "!process.env.KNOMO_LAYOUT_PLAYWRIGHT"].join(" ") : "";
			fs.writeFileSync(path.join(root, "tests", name + ".test.ts"), marker);
			fs.writeFileSync(path.join(compiled, "tests", name + ".test.js"), [
				"const assert = require('node:assert/strict');",
				"require('node:test')('phase fixture', { " + marker + " }, () => {",
				"require('node:fs').appendFileSync('phase-log.txt', '" + name + "\\n');",
				"assert.equal(Boolean(process.env.KNOMO_LAYOUT_PLAYWRIGHT), " + browser + ");",
				"assert.equal(process.env.KNOMO_TEST_SCALE, process.env.KNOMO_EXPECT_SCALE || 'stress');",
				"assert.notEqual(process.env.KNOMO_FAIL_PHASE, '" + name + "');",
				"});",
			].join("\n"));
		}
		for (const [failure, expected] of [["", ["Node", "Browser"]], ["Node", ["Node"]], ["Browser", ["Node", "Browser"]]] as const) {
			const trace = path.join(root, "phase-log.txt");
			fs.writeFileSync(trace, "");
			const env: NodeJS.ProcessEnv = { ...process.env, KNOMO_LAYOUT_PLAYWRIGHT: playwright, KNOMO_FAIL_PHASE: failure };
			delete env.NODE_TEST_CONTEXT;
			const result = spawnSync(process.execPath, [path.join(compiled, "scripts/run-tests.js"), "--suite=all", "--test-reporter=spec"], {
				cwd: root, encoding: "utf8", env,
			});
			assert.equal(result.status, failure ? 1 : 0, result.stderr || result.stdout);
			assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split("\n"), expected);
		}
		fs.writeFileSync(path.join(root, "phase-log.txt"), "");
		const env: NodeJS.ProcessEnv = { ...process.env, KNOMO_LAYOUT_PLAYWRIGHT: playwright };
		delete env.NODE_TEST_CONTEXT;
		const result = spawnSync(process.execPath, [
			path.join(compiled, "scripts/run-tests.js"), "--suite=browser", "--test-reporter=spec", "--files", "Browser.test.ts",
		], { cwd: root, encoding: "utf8", env: { ...env, KNOMO_EXPECT_SCALE: "normal" } });
		assert.equal(result.status, 0, result.stderr || result.stdout);
		assert.equal(fs.readFileSync(path.join(root, "phase-log.txt"), "utf8"), "Browser\n");
		assert.doesNotMatch(result.stderr, /will be skipped/u);

		// 混合选择时只提示补跑被跳过的文件，保留普通文件的执行结果。
		fs.writeFileSync(path.join(root, "phase-log.txt"), "");
		delete env.KNOMO_LAYOUT_PLAYWRIGHT;
		const mixed = spawnSync(process.execPath, [
			path.join(compiled, "scripts/run-tests.js"), "--test-reporter=dot", "--files", "Node.test.ts", "Browser.test.ts",
		], { cwd: root, encoding: "utf8", env: { ...env, KNOMO_EXPECT_SCALE: "normal" } });
		assert.equal(mixed.status, 0, mixed.stderr || mixed.stdout);
		assert.equal(fs.readFileSync(path.join(root, "phase-log.txt"), "utf8"), "Node\n");
		assert.match(mixed.stderr, /^npm run test:browser -- --files tests\/Browser\.test\.ts$/mu);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("node 集合显式关闭浏览器，局部测试仍保留调用者的环境", async () => {
	const env = { KNOMO_LAYOUT_PLAYWRIGHT: "custom-playwright", KNOMO_LAYOUT_BROWSER: "custom-browser" };
	assert.equal((await prepareTestEnvironment(["--suite=node"], env)).KNOMO_LAYOUT_PLAYWRIGHT, undefined);
	assert.deepEqual(await prepareTestEnvironment(["--files", "Example.test.ts"], env), env);
	assert.equal(env.KNOMO_LAYOUT_PLAYWRIGHT, "custom-playwright");
});

test("all 和 browser 缺少浏览器依赖时返回失败并说明安装方法", () => {
	for (const args of [["--suite=all"], ["--suite=browser"], ["--suite=browser", "--files", "NavigationFocus.browser.test.ts"]]) {
		const result = spawnSync(process.execPath, [runnerPath, ...args], {
			encoding: "utf8", env: { ...process.env, KNOMO_LAYOUT_PLAYWRIGHT: path.join(os.tmpdir(), "knomo-no-playwright-installed.cjs") },
		});
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /Browser tests are required/u);
		assert.match(result.stderr, /npm run test:browser:install/u);
		assert.doesNotMatch(result.stdout, /# SKIP|ℹ pass/u);
	}
});

test("安装了 Playwright 但缺少 Chromium 时仍拒绝全量验证", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "knomo-no-browser-"));
	try {
		const result = spawnSync(process.execPath, [runnerPath, "--suite=all"], {
			encoding: "utf8", env: { ...process.env, KNOMO_LAYOUT_PLAYWRIGHT: require.resolve("playwright"), KNOMO_LAYOUT_BROWSER: "chromium", PLAYWRIGHT_BROWSERS_PATH: root },
		});
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /Browser tests are required/u);
		assert.match(result.stderr, /Executable doesn't exist/u);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("run-tests maps only current test sources to compiled test files", () => {
	assert.deepEqual(
		getCompiledTestFilesForSources([
			"stale.test.js",
			"zeta.test.ts",
			"helper.ts",
			"alpha.test.ts",
		], path.join(".tmp", "compiled", "tests")),
		[
			path.join(".tmp", "compiled", "tests", "alpha.test.js"),
			path.join(".tmp", "compiled", "tests", "zeta.test.js"),
		],
	);
});

test("run-tests reports missing compiled files from the mapped source list", () => {
	const missing = getMissingFiles([
		"alpha.test.js",
		"stale.test.js",
		"zeta.test.js",
	], (filePath) => filePath !== "stale.test.js");

	assert.deepEqual(missing, ["stale.test.js"]);
});

test("run-tests passes explicit files to node test", () => {
	assert.deepEqual(
		getNodeTestArgs(["alpha.test.js", "zeta.test.js"]),
		[
			"--test",
			"--test-concurrency=2",
			"alpha.test.js",
			"zeta.test.js",
		],
	);
});

test("run-tests forwards extra node test arguments before test files", () => {
	assert.deepEqual(
		getNodeTestArgs(["alpha.test.js", "zeta.test.js"], ["--test-name-pattern=WikiLink"]),
		[
			"--test",
			"--test-concurrency=2",
			"--test-name-pattern=WikiLink",
			"alpha.test.js",
			"zeta.test.js",
		],
	);
});

test("run-tests keeps product test sources when no file selection is provided", () => {
	assert.deepEqual(
		getRunTestSelection(
			["zeta.test.ts", "helper.ts", "alpha.test.ts"],
			["--test-reporter=dot"],
		),
		{
			sourceFileNames: ["zeta.test.ts", "helper.ts", "alpha.test.ts"],
			extraNodeTestArgs: ["--test-reporter=dot"],
		},
	);
});

test("product and tooling partition every current test source exactly once", () => {
	const sources = fs.readdirSync("tests").filter((file) => file.endsWith(".test.ts")).sort();
	const product = getRunTestSelection(sources, []).sourceFileNames;
	const tooling = getRunTestSelection(sources, ["--suite=tooling"]).sourceFileNames;
	const all = getRunTestSelection(sources, ["--suite=all"]).sourceFileNames;
	assert.deepEqual(tooling, ["ReleaseCheck.test.ts", "ReleaseVersion.test.ts", "VerifyCore.test.ts", "runTests.test.ts"]);
	assert.deepEqual(all, sources);
	assert.deepEqual([...product, ...tooling].sort(), sources);
	assert.equal(new Set([...product, ...tooling]).size, sources.length);
	const [nodeRun, browserRun] = getTestRuns(sources, ["--suite=all"]);
	assert.deepEqual([...nodeRun.sourceFileNames, ...browserRun.sourceFileNames].sort(), sources);
	assert.ok(nodeRun.sourceFileNames.includes("MemoRelationsUi.test.ts"));
	assert.ok(browserRun.sourceFileNames.includes("MemoRelationsUi.browser.test.ts"));
	for (const file of ["CatalogArchitectureGuard.test.ts", "P8SyncAcceptance.test.ts",
		"DiaryMemoParser.test.ts", "IndependentTrashService.test.ts", "MarkdownMutationService.test.ts",
		"MonthlyProjectionCoordinator.test.ts"]) {
		assert.ok(product.includes(file), `${file} must remain in the product gate.`);
	}
	assert.deepEqual(getRunTestSelection(sources, ["--suite=product"]).sourceFileNames, product);
});

test("new test names default to product and suite options do not reach Node", () => {
	const sources = ["FutureIdentityGuardBenchmarkP8.test.ts", "runTests.test.ts"];
	assert.deepEqual(getRunTestSelection(sources, ["--test-reporter=dot"]), {
		sourceFileNames: [sources[0]], extraNodeTestArgs: ["--test-reporter=dot"],
	});
	assert.deepEqual(getRunTestSelection(sources, ["--suite=tooling", "--test-reporter=dot"]), {
		sourceFileNames: [sources[1]], extraNodeTestArgs: ["--test-reporter=dot"],
	});
	assert.deepEqual(getRunTestSelection(sources, ["--files", "tests/runTests.test.ts"]).sourceFileNames, [sources[1]]);
});

test("run-tests rejects invalid or conflicting suite selections", () => {
	for (const args of [["--suite=unknown"], ["--suite=all", "--suite=product"],
		["--suite=tooling", "--files", "runTests.test.ts"]]) {
		assert.throws(() => getRunTestSelection(["runTests.test.ts"], args), /suite/u);
	}
});

test("run-tests selects requested source files after the files marker", () => {
	assert.deepEqual(
		getRunTestSelection(
			["zeta.test.ts", "helper.ts", "alpha.test.ts"],
			[
				"--test-reporter=dot",
				"--files",
				"tests\\zeta.test.ts",
				"tests/alpha.test.ts",
				"tests/zeta.test.ts",
			],
		),
		{
			sourceFileNames: ["alpha.test.ts", "zeta.test.ts"],
			extraNodeTestArgs: ["--test-reporter=dot"],
		},
	);
});

test("run-tests rejects an empty file selection", () => {
	assert.throws(
		() => getRunTestSelection(["alpha.test.ts"], ["--files"]),
		/Pass at least one tests\/.*\.test\.ts file after --files\./u,
	);
});

test("run-tests rejects unavailable test source files", () => {
	assert.throws(
		() => getRunTestSelection(["alpha.test.ts"], ["--files", "tests/missing.test.ts"]),
		/Unknown test source files: missing\.test\.ts/u,
	);
});

function unwrapExpression(expr: ts.Expression): ts.Expression {
	let current = expr;
	while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) {
		current = current.expression;
	}
	return current;
}

function isProcessEnvExpression(expr: ts.Expression): boolean {
	const target = unwrapExpression(expr);
	return ts.isPropertyAccessExpression(target)
		&& ts.isIdentifier(target.expression)
		&& target.expression.text === "process"
		&& target.name.text === "env";
}

function resolveLocalTestImport(fromFile: string, specifier: string, testsDir: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const base = path.resolve(path.dirname(fromFile), specifier);
	const resolvedTestsDir = path.resolve(testsDir);
	const candidates = [base, `${base}.ts`, path.join(base, "index.ts")];
	for (const candidate of candidates) {
		const relative = path.relative(resolvedTestsDir, candidate);
		if (!relative.startsWith("..") && !path.isAbsolute(relative) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
			return candidate;
		}
	}
	return null;
}

// 仅检查语法树中的实际代码线索，避免被工具测试中的示例字符串或注释误导。
// 限制：无法静态识别动态拼接环境变量名或完全不引用 Playwright/环境变量/命名的跳过逻辑。
function detectBrowserTestCues(filePath: string, testsDir: string, visited = new Set<string>(), isEntry = true): string[] {
	const absolute = path.resolve(filePath);
	if (visited.has(absolute) || !fs.existsSync(absolute)) return [];
	visited.add(absolute);

	const cues = new Set<string>();
	if (isEntry && path.basename(absolute).endsWith(".browser.test.ts")) {
		cues.add("browser-filename");
	}
	const sourceText = fs.readFileSync(absolute, "utf8");
	const sourceFile = ts.createSourceFile(absolute, sourceText, ts.ScriptTarget.Latest, true);
	const localImports: string[] = [];

	const visit = (node: ts.Node): void => {
		if (ts.isPropertyAccessExpression(node)
			&& isProcessEnvExpression(node.expression)
			&& node.name.text === "KNOMO_LAYOUT_PLAYWRIGHT") {
			cues.add("env:KNOMO_LAYOUT_PLAYWRIGHT");
		}
		if (ts.isElementAccessExpression(node)
			&& isProcessEnvExpression(node.expression)
			&& ts.isStringLiteralLike(node.argumentExpression)
			&& node.argumentExpression.text === "KNOMO_LAYOUT_PLAYWRIGHT") {
			cues.add("env:KNOMO_LAYOUT_PLAYWRIGHT");
		}
		if (ts.isVariableDeclaration(node)
			&& ts.isObjectBindingPattern(node.name)
			&& node.initializer !== undefined
			&& isProcessEnvExpression(node.initializer)) {
			for (const element of node.name.elements) {
				const propName = element.propertyName ?? element.name;
				if ((ts.isIdentifier(propName) || ts.isStringLiteralLike(propName))
					&& propName.text === "KNOMO_LAYOUT_PLAYWRIGHT") {
					cues.add("env:KNOMO_LAYOUT_PLAYWRIGHT");
				}
			}
		}
		if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
			const specifier = node.moduleSpecifier.text;
			if (specifier === "playwright") cues.add("playwright-module");
			else localImports.push(specifier);
		}
		if (ts.isCallExpression(node)) {
			const callee = unwrapExpression(node.expression);
			if (ts.isIdentifier(callee) && callee.text === "require" && node.arguments.length === 1) {
				const arg = node.arguments[0];
				if (ts.isStringLiteralLike(arg)) {
					if (arg.text === "playwright") cues.add("playwright-module");
					else localImports.push(arg.text);
				}
			}
			if (callee.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1) {
				const arg = node.arguments[0];
				if (ts.isStringLiteralLike(arg) && arg.text === "playwright") {
					cues.add("playwright-module");
				}
			}
			if (ts.isPropertyAccessExpression(callee)
				&& callee.name.text === "launch"
				&& ts.isIdentifier(callee.expression)
				&& ["chromium", "webkit", "firefox"].includes(callee.expression.text)) {
				cues.add("playwright-launch");
			}
		}
		ts.forEachChild(node, visit);
	};

	visit(sourceFile);
	for (const specifier of localImports) {
		const imported = resolveLocalTestImport(absolute, specifier, testsDir);
		if (!imported) continue;
		for (const cue of detectBrowserTestCues(imported, testsDir, visited, false)) {
			cues.add(`imported:${cue}`);
		}
	}
	return [...cues].sort();
}

function findMisclassifiedBrowserTests(sources: readonly string[], testsDir = "tests") {
	const [nodeRun, browserRun] = getTestRuns(sources, ["--suite=all"]);
	const browserSet = new Set(browserRun.sourceFileNames);
	const leakedToNode: Array<{ file: string; cues: string[] }> = [];
	const unexpectedInBrowser: string[] = [];
	for (const file of sources) {
		const cues = detectBrowserTestCues(path.join(testsDir, file), testsDir);
		if (cues.length > 0 && !browserSet.has(file)) {
			leakedToNode.push({ file, cues });
		} else if (cues.length === 0 && browserSet.has(file)) {
			unexpectedInBrowser.push(file);
		}
	}
	return { nodeRun, browserRun, leakedToNode, unexpectedInBrowser };
}

test("actual test grouping matches independent browser test cues without tooling false positives", () => {
	const sources = fs.readdirSync("tests").filter((file) => file.endsWith(".test.ts")).sort();
	const audit = findMisclassifiedBrowserTests(sources, "tests");
	assert.deepEqual(audit.leakedToNode, [], `Browser tests misclassified into Node: ${JSON.stringify(audit.leakedToNode)}`);
	assert.deepEqual(audit.unexpectedInBrowser, [], `Non-browser tests unexpectedly routed to Chromium: ${JSON.stringify(audit.unexpectedInBrowser)}`);
	assert.ok(audit.browserRun.sourceFileNames.includes("MemoCardFolding.browser.test.ts"));
	assert.ok(audit.browserRun.sourceFileNames.includes("MobilePopupLayout.test.ts"));
	assert.ok(audit.browserRun.sourceFileNames.includes("ViewRefreshLayout.test.ts"));
	for (const toolingFile of ["runTests.test.ts", "ReleaseCheck.test.ts", "VerifyCore.test.ts"]) {
		assert.ok(audit.nodeRun.sourceFileNames.includes(toolingFile), `${toolingFile} must stay in Node`);
		assert.deepEqual(detectBrowserTestCues(path.join("tests", toolingFile), "tests"), [], toolingFile);
	}
});

test("browser classification audit reports leaked files that skip in Node without Chromium selection", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "knomo-browser-audit-"));
	const previousCwd = process.cwd();
	try {
		fs.mkdirSync(path.join(root, "tests", "helpers"), { recursive: true });
		fs.writeFileSync(path.join(root, "tests", "helpers", "browserGate.ts"),
			"export const shouldSkipBrowser = () => !process.env.KNOMO_LAYOUT_PLAYWRIGHT;\n", "utf8");
		const fixtures: Record<string, string> = {
			"StandardBrowser.test.ts": [
				"import test from 'node:test';",
				"test('standard', { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, () => {});",
			].join("\n"),
			"LocalVarSkip.test.ts": [
				"import test from 'node:test';",
				"const skipBrowser = !process.env.KNOMO_LAYOUT_PLAYWRIGHT;",
				"test('local var', { skip: skipBrowser }, () => {});",
			].join("\n"),
			"HelperFuncSkip.test.ts": [
				"import test from 'node:test';",
				"const computeSkip = () => !process.env.KNOMO_LAYOUT_PLAYWRIGHT;",
				"test('helper func', { skip: computeSkip() }, () => {});",
			].join("\n"),
			"ImportedHelperSkip.test.ts": [
				"import test from 'node:test';",
				"import { shouldSkipBrowser } from './helpers/browserGate';",
				"test('imported helper', { skip: shouldSkipBrowser() }, () => {});",
			].join("\n"),
			"BracketEnvSkip.test.ts": [
				"import test from 'node:test';",
				"test('bracket env', { skip: !process.env['KNOMO_LAYOUT_PLAYWRIGHT'] }, () => {});",
			].join("\n"),
			"DestructuredEnvSkip.test.ts": [
				"import test from 'node:test';",
				"const { KNOMO_LAYOUT_PLAYWRIGHT } = process.env;",
				"test('destructured env', { skip: !KNOMO_LAYOUT_PLAYWRIGHT }, () => {});",
			].join("\n"),
			"DirectPlaywright.test.ts": [
				"import test from 'node:test';",
				"const { chromium } = require('playwright');",
				"test('direct playwright', async () => { await chromium.launch(); });",
			].join("\n"),
			"NamedOnly.browser.test.ts": "import test from 'node:test';\ntest('named', () => {});\n",
			"ToolingStrings.test.ts": [
				"import test from 'node:test';",
				"// skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT chromium.launch()",
				"const sample = 'process.env.KNOMO_LAYOUT_PLAYWRIGHT and playwright';",
				"const env = { ...process.env, KNOMO_LAYOUT_PLAYWRIGHT: 'fake' };",
				"void [sample, env.KNOMO_LAYOUT_PLAYWRIGHT, require.resolve('playwright')];",
				"test('tooling', () => {});",
			].join("\n"),
		};
		for (const [name, content] of Object.entries(fixtures)) {
			fs.writeFileSync(path.join(root, "tests", name), content, "utf8");
		}
		process.chdir(root);
		const sources = Object.keys(fixtures).sort();
		const audit = findMisclassifiedBrowserTests(sources, "tests");
		assert.deepEqual(audit.browserRun.sourceFileNames, ["StandardBrowser.test.ts"]);
		assert.deepEqual(audit.unexpectedInBrowser, []);
		assert.deepEqual(audit.leakedToNode.map((entry) => entry.file), [
			"BracketEnvSkip.test.ts",
			"DestructuredEnvSkip.test.ts",
			"DirectPlaywright.test.ts",
			"HelperFuncSkip.test.ts",
			"ImportedHelperSkip.test.ts",
			"LocalVarSkip.test.ts",
			"NamedOnly.browser.test.ts",
		]);
		assert.equal(audit.leakedToNode.some((entry) => entry.file === "ToolingStrings.test.ts"), false);

		// 确认模拟漏分文件在无 KNOMO_LAYOUT_PLAYWRIGHT 的 Node 运行中确实会被跳过。
		const leakedJs = path.join(root, "leaked.test.js");
		fs.writeFileSync(leakedJs, [
			"const test = require('node:test');",
			"const skipBrowser = !process.env.KNOMO_LAYOUT_PLAYWRIGHT;",
			"test('leaked browser case', { skip: skipBrowser }, () => { throw new Error('should not run'); });",
		].join("\n"), "utf8");
		const env = { ...process.env };
		delete env.KNOMO_LAYOUT_PLAYWRIGHT;
		delete env.NODE_TEST_CONTEXT;
		const nodeRun = spawnSync(process.execPath, ["--test", "--test-reporter=spec", leakedJs], {
			cwd: root, encoding: "utf8", env,
		});
		assert.equal(nodeRun.status, 0, nodeRun.stderr);
		assert.match(nodeRun.stdout, /skipped 1/u);
	} finally {
		process.chdir(previousCwd);
		fs.rmSync(root, { recursive: true, force: true });
	}
});
