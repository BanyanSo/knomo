import test from "node:test";
import assert from "node:assert/strict";

import type { App, TFile } from "obsidian";
import { stripTrailingWikiLink } from "../src/utils/references";

import { IMAGE_RESOURCE_CACHE_LIMIT, ImageResourceCache } from "../src/ui/ImageResourceCache";
import { parseMemoImages } from "../src/utils/markdown";
import {
	parseMemoCardPreviewLite,
	resolveMemoPreviewImages,
} from "../src/ui/MemoCardPreview";

test("预览完整路径保留硬换行、缩进及有效空行，引用只移除自身分隔空格", () => {
	for (const text of ["\n    code\n\n", "first  \nsecond\\\nthird<br>fourth\n\n", "\n> quote\n>\n> next\n"]) {
		assert.equal(parseMemoCardPreviewLite(text).text, text);
		const withReference = `${text} [[Daily/other#^anchor|source]]`;
		assert.equal(parseMemoCardPreviewLite(stripTrailingWikiLink(withReference)).text, text);
	}
	assert.equal(stripTrailingWikiLink("    first  [[Other#^anchor]]\nsecond\n\n"), "    first  \nsecond\n\n");
	assert.equal(stripTrailingWikiLink("first  \n\n[[Other#^anchor]]\n\nlast\n"), "first  \n\n\nlast\n");
	assert.equal(stripTrailingWikiLink("    first  \r\n[[Other#^anchor]]\r\nnext\r\n"), "    first  \r\nnext\r\n");
});

test("保真路径仍按原顺序提取纯图片和图片网格，图文正文的空白不被清理", () => {
	const onlyImages = parseMemoCardPreviewLite("![[a.png]]\n\n![b](b.png) ![[c.png]]");
	assert.equal(onlyImages.text, "");
	assert.deepEqual(onlyImages.imageRefs.map(image => image.path), ["a.png", "b.png", "c.png"]);
	const mixed = parseMemoCardPreviewLite("    code\n\nfirst  \nsecond ![[a.png]]\n\nend\n");
	assert.equal(mixed.text, "    code\n\nfirst  \nsecond \n\nend\n");
	assert.equal(mixed.imageRefs[0].path, "a.png");
});

test("parses memo card images in source order and removes image syntax from preview text", () => {
	const app = createAppStub([
		"image.png",
		"folder/image name.png",
		"photo.webp",
	]);
	const preview = parseMemoCardPreview(
		[
			"before ![[image.png|300]] middle ![local](<folder/image name.png>)",
			"after ![[photo.webp#fragment]] ![remote](https://example.com/a.jpg?size=1)",
		].join("\n"),
		"Daily/2026-06-11.md",
		app,
	);

	assert.equal(preview.text, "before  middle \nafter  ");
	assert.deepEqual(preview.images.map((image) => image.path), [
		"image.png",
		"folder/image name.png",
		"photo.webp",
		"https://example.com/a.jpg?size=1",
	]);
	assert.deepEqual(preview.images.map((image) => image.url), [
		"app://image.png",
		"app://folder/image name.png",
		"app://photo.webp",
		"https://example.com/a.jpg?size=1",
	]);
	assert.equal(preview.images[1].alt, "local");
	assert.equal(preview.images[3].isRemote, true);
});

test("parseMemoCardPreviewLite strips image syntax without resolving local files", () => {
	const content = "before ![[image.png|300]] middle ![local](<folder/image name.png>) after";
	const preview = parseMemoCardPreviewLite(content);

	assert.equal(preview.text, "before  middle  after");
	assert.deepEqual(preview.imageRefs.map((image) => image.path), [
		"image.png",
		"folder/image name.png",
	]);
	assert.deepEqual(preview.imageRefs.map((image) => content.slice(image.start, image.end)), [
		"![[image.png|300]]",
		"![local](<folder/image name.png>)",
	]);
	assert.equal(preview.imageRefs[1].alt, "local");
});

test("keeps size-only Markdown image labels out of local and remote preview alt text", () => {
	const app = createAppStub(["local.png", "labeled.png"]);
	const preview = parseMemoCardPreview(
		[
			"![200](local.png)",
			"![ 320 ](https://example.com/remote.png)",
			"![图 200](labeled.png)",
		].join(" "),
		"Daily/2026-06-11.md",
		app,
	);

	assert.deepEqual(preview.images.map((image) => image.alt), ["", "", "图 200"]);
});

test("skips fenced code blocks, inline code, and incomplete image syntax", () => {
	const app = createAppStub(["real.png"]);
	const preview = parseMemoCardPreview(
		[
			"keep `![inline](inline.png)`",
			"```",
			"![code](code.png)",
			"```",
			"show ![[real.png]]",
			"incomplete ![alt](missing.png",
		].join("\n"),
		"Daily/2026-06-11.md",
		app,
	);

	assert.equal(
		preview.text,
		[
			"keep `![inline](inline.png)`",
			"```",
			"![code](code.png)",
			"```",
			"show ",
			"incomplete ![alt](missing.png",
		].join("\n"),
	);
	assert.deepEqual(preview.images.map((image) => image.path), ["real.png"]);
});

test("preview extracts images outside valid fences without shifting CRLF source offsets", () => {
	const firstImage = "![[first.png]]", lastImage = "![last](last.png)";
	const content = ["```lang`info", `keep ${firstImage}`, "   ~~~text", "   ~~~\u00a0", "![example](example.png)",
		" ~~~~ \t", `正文 ${lastImage}`].join("\r\n");
	const preview = parseMemoCardPreviewLite(content);
	assert.deepEqual(preview.imageRefs.map(image => image.path), ["first.png", "last.png"]);
	assert.deepEqual(preview.imageRefs.map(image => content.slice(image.start, image.end)), [firstImage, lastImage]);
	assert.equal(preview.text, content.replace(firstImage, "").replace(lastImage, ""));
});

test("rejects unsupported url schemes without using them as image src", () => {
	const app = createAppStub([]);
	const preview = parseMemoCardPreview(
		"![bad](data:image/png;base64,abc) ![js](javascript:alert.png) ![blob](blob:https://example.com/a.png)",
		"Daily/2026-06-11.md",
		app,
	);

	assert.equal(preview.text, "");
	assert.equal(preview.images.length, 3);
	assert.deepEqual(preview.images.map((image) => image.url), [undefined, undefined, undefined]);
	assert.deepEqual(preview.images.map((image) => image.unresolved), [true, true, true]);
});

test("keeps unsupported non-image resources in preview text", () => {
	const app = createAppStub([]);
	const preview = parseMemoCardPreview("doc ![[file.pdf]] video ![clip](clip.mp4)", "Daily/2026-06-11.md", app);

	assert.equal(preview.text, "doc ![[file.pdf]] video ![clip](clip.mp4)");
	assert.equal(preview.images.length, 0);
});

test("marks missing local images unresolved and leaves pure image memo text empty", () => {
	const app = createAppStub([]);
	const preview = parseMemoCardPreview("![[missing.png]]", "Daily/2026-06-11.md", app);

	assert.equal(preview.text, "");
	assert.equal(preview.images.length, 1);
	assert.equal(preview.images[0].path, "missing.png");
	assert.equal(preview.images[0].url, undefined);
	assert.equal(preview.images[0].unresolved, true);
});

test("parses nested destinations, optional titles, escaped brackets, and Obsidian dimensions", () => {
	const app = createAppStub([
		"folder/photo(1).png",
		"folder/image name.png",
		"image.png",
	]);
	const preview = parseMemoCardPreview(
		[
			"![nested](folder/photo(1).png \"title\")",
			"![angle](<folder/image name.png> 'title')",
			"![escaped \\] alt](image.png)",
			"![[image.png|300x200]]",
		].join(" "),
		"Daily/2026-06-15.md",
		app,
	);

	assert.equal(preview.text, "");
	assert.deepEqual(preview.images.map((image) => image.path), [
		"folder/photo(1).png",
		"folder/image name.png",
		"image.png",
		"image.png",
	]);
	assert.equal(preview.images[2].alt, "escaped ] alt");
});

test("keeps malformed Markdown image syntax in preview text", () => {
	const app = createAppStub([]);
	const content = "before ![bad](photo.png \"unfinished) after";

	const preview = parseMemoCardPreview(content, "Daily/2026-06-15.md", app);

	assert.equal(preview.text, content);
	assert.equal(preview.images.length, 0);
});

test("versions local resource urls with the attachment modification time", () => {
	const app = createAppStub(["photo.png"], 1_718_438_400_000);
	const preview = parseMemoCardPreview("![[photo.png]]", "Daily/2026-06-15.md", app);

	assert.equal(preview.images[0].url, "app://photo.png?knomo-mtime=1718438400000");
	assert.equal(preview.images[0].resourcePath, "photo.png");
});

test("caches resolved image resources across preview text changes", () => {
	const app = createAppStub(["photo.png"]);
	const cache = new ImageResourceCache();

	const first = parseMemoCardPreview("first ![[photo.png]]", "Daily/2026-06-15.md", app, cache);
	const second = parseMemoCardPreview("second ![[photo.png]]", "Daily/2026-06-15.md", app, cache);

	assert.equal(first.images[0].url, "app://photo.png");
	assert.equal(second.images[0].url, "app://photo.png");
	assert.equal(getResolveCount(app), 1);
});

test("invalidates cached image resources by changed attachment path", () => {
	const app = createAppStub(["photo.png"]);
	const cache = new ImageResourceCache();

	parseMemoCardPreview("![[photo.png]]", "Daily/2026-06-15.md", app, cache);
	cache.invalidateImagePaths(["Attachments/photo.png"]);
	parseMemoCardPreview("![[photo.png]]", "Daily/2026-06-15.md", app, cache);

	assert.equal(getResolveCount(app), 2);
});

test("resolves percent-encoded Obsidian image embed paths", () => {
	const app = createAppStub(["Assets/a b c.jpg"]);
	const preview = parseMemoCardPreview("![[Assets/a%20b%20c.jpg]]", "Daily/2026-06-15.md", app);

	assert.equal(preview.text, "");
	assert.equal(preview.images[0].path, "Assets/a b c.jpg");
	assert.equal(preview.images[0].url, "app://Assets/a b c.jpg");
	assert.equal(preview.images[0].resourcePath, "Assets/a b c.jpg");
	assert.equal(preview.images[0].unresolved, undefined);
});

test("resolves percent-encoded local Markdown image paths", () => {
	const app = createAppStub(["Pasted image 20260606110900.png"]);
	const preview = parseMemoCardPreview(
		"![](Pasted%20image%2020260606110900.png) ![remote](https://example.com/Pasted%20image%2020260606110900.png)",
		"Daily/2026-06-15.md",
		app,
	);

	assert.equal(preview.text, "");
	assert.deepEqual(preview.images.map((image) => image.path), [
		"Pasted image 20260606110900.png",
		"https://example.com/Pasted%20image%2020260606110900.png",
	]);
	assert.deepEqual(preview.images.map((image) => image.url), [
		"app://Pasted image 20260606110900.png",
		"https://example.com/Pasted%20image%2020260606110900.png",
	]);
	assert.equal(preview.images[0].resourcePath, "Pasted image 20260606110900.png");
	assert.equal(preview.images[1].isRemote, true);
});

function createAppStub(paths: string[], modifiedAt?: number): App {
	const files = new Map<string, TFile>();
	let resolveCount = 0;
	for (const path of paths) {
		files.set(path, {
			path,
			stat: modifiedAt === undefined ? undefined : { mtime: modifiedAt },
		} as TFile);
	}
	return {
		metadataCache: {
			getFirstLinkpathDest: (path: string) => {
				resolveCount += 1;
				return files.get(path) ?? null;
			},
		},
		vault: {
			getResourcePath: (file: TFile) => `app://${file.path}`,
		},
		knomoResolveCount: () => resolveCount,
	} as unknown as App;
}

function getResolveCount(app: App): number {
	return (app as unknown as { knomoResolveCount: () => number }).knomoResolveCount();
}

function parseMemoCardPreview(
	content: string,
	sourcePath: string,
	app: App,
	imageResourceCache = new ImageResourceCache(),
) {
	return resolveMemoPreviewImages(parseMemoCardPreviewLite(content), sourcePath, app, imageResourceCache);
}


test("图片解析 LRU 淘汰最久未用项，保留热项并支持完整清理", () => {
	const app = createAppStub(["photo.png"]);
	const cache = new ImageResourceCache();
	cache.get("Daily/hot.md", "photo.png", app);
	for (let index = 0; index < IMAGE_RESOURCE_CACHE_LIMIT - 1; index++) cache.get(`Daily/${index}.md`, "photo.png", app);
	assert.equal(getResolveCount(app), IMAGE_RESOURCE_CACHE_LIMIT);
	cache.get("Daily/hot.md", "photo.png", app);
	cache.get("Daily/new.md", "photo.png", app);
	cache.get("Daily/hot.md", "photo.png", app);
	assert.equal(getResolveCount(app), IMAGE_RESOURCE_CACHE_LIMIT + 1);
	cache.get("Daily/0.md", "photo.png", app);
	assert.equal(getResolveCount(app), IMAGE_RESOURCE_CACHE_LIMIT + 2);
	cache.clear();
	cache.get("Daily/hot.md", "photo.png", app);
	assert.equal(getResolveCount(app), IMAGE_RESOURCE_CACHE_LIMIT + 3);
});

test("图片反色 #invert 与路径解析分离，保留原文尺寸与其他片段，同图并排仅解析一次", () => {
	const app = createAppStub(["a.png"]);
	const cache = new ImageResourceCache();
	const content = [
		"![[a.png]]",
		"![[a.png#invert]]",
		"![[a.png#invert|300]]",
		"![](a.png#invert)",
		"![[a.png#other]]",
		"![300](a.png#invert)",
		"![remote](https://example.com/a.png#invert)",
		"![keep](https://example.com/b.png#section#invert)",
	].join(" ");
	const preview = parseMemoCardPreview(content, "Daily/2026-06-15.md", app, cache);
	assert.equal(preview.text, "");
	assert.deepEqual(preview.images.map(image => image.path), [
		"a.png",
		"a.png",
		"a.png",
		"a.png",
		"a.png",
		"a.png",
		"https://example.com/a.png",
		"https://example.com/b.png#section",
	]);
	assert.deepEqual(preview.images.map(image => image.invert === true), [
		false, true, true, true, false, true, true, true,
	]);
	assert.equal(preview.images[2].raw, "![[a.png#invert|300]]");
	assert.equal(preview.images[5].alt, "");
	assert.equal(getResolveCount(app), 1, "同一本地图片不同反色引用应共享路径缓存");

	const memoImages = parseMemoImages("![[a.png]] ![[a.png#invert|300]] ![](a.png#invert)");
	assert.deepEqual(memoImages, [
		{ path: "a.png", altText: "", syntax: "obsidian_embed" },
		{ path: "a.png", altText: "", syntax: "obsidian_embed", invert: true },
		{ path: "a.png", altText: "", syntax: "markdown_image", invert: true },
	]);
});
