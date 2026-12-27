import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

let preparation: Promise<void> | undefined;

export async function prepareObsidianStub(): Promise<void> {
	for (const name of ["Banyan-WeChat-Reward.png", "buymeacoffe-code.png", "share-reflection-cover.webp"]) {
		const imagePath = resolve(__dirname, "../../src/assets", name);
		await mkdir(dirname(imagePath), { recursive: true });
		await copyFile(resolve("src/assets", name), imagePath);
	}
	const obsidianStubPath = resolve(__dirname, "../../node_modules/obsidian/index.js");
	await mkdir(dirname(obsidianStubPath), { recursive: true });
	await writeFile(obsidianStubPath, buildObsidianStub());
}

export async function ensureObsidianStub(): Promise<void> {
	// 运行器统一准备磁盘文件；直接运行单文件时仍可独立初始化。
	if (process.env.KNOMO_TEST_PREPARED !== "1") {
		preparation ??= prepareObsidianStub().catch(error => { preparation = undefined; throw error; });
		await preparation;
	}
	require.extensions[".png"] = (module, filename) => {
		module.exports = "data:image/png;base64," + readFileSync(filename).toString("base64");
	};
	require.extensions[".jpg"] = (module, filename) => {
		module.exports = "data:image/jpeg;base64," + readFileSync(filename).toString("base64");
	};
	require.extensions[".webp"] = (module, filename) => {
		module.exports = "data:image/webp;base64," + readFileSync(filename).toString("base64");
	};
}

export async function useRealObsidianMoment(): Promise<() => void> {
	await ensureObsidianStub();
	const obsidian = require("obsidian") as { moment: typeof import("obsidian").moment };
	const stubMoment = obsidian.moment;
	const moment = require("moment") as typeof stubMoment;
	const locale = moment.locale();
	obsidian.moment = moment;
	return () => {
		obsidian.moment = stubMoment;
		moment.locale(locale);
	};
}

function buildObsidianStub(): string {
	return [
		"class TFile {",
		"  constructor(path = '') {",
		"    this.path = path;",
		"    this.name = String(path).split('/').pop() || '';",
		"    const dotIndex = this.name.lastIndexOf('.');",
		"    this.extension = dotIndex === -1 ? '' : this.name.slice(dotIndex + 1);",
		"    this.basename = dotIndex === -1 ? this.name : this.name.slice(0, dotIndex);",
		"    this.stat = { mtime: 0, size: 0 };",
		"  }",
		"}",
		"class TExternalFile extends TFile {",
		"  constructor(path = '', realPath = path) {",
		"    super(path);",
		"    this._realPath = realPath;",
		"  }",
		"  getRealPath() { return this._realPath; }",
		"}",
		"class TFolder {",
		"  constructor(path = '') {",
		"    this.path = path;",
		"    this.name = String(path).split('/').pop() || '';",
		"    this.children = [];",
		"  }",
		"}",
		"const Vault = {",
		"  recurseChildren(folder, callback) {",
		"    for (const child of folder.children ?? []) {",
		"      callback(child);",
		"      if (child instanceof TFolder) Vault.recurseChildren(child, callback);",
		"    }",
		"  },",
		"};",
		"const normalizePath = (value) => String(value)",
		"  .normalize('NFC')",
		"  .replace(/\\\\/g, '/')",
		"  .replace(/\\/+/g, '/')",
		"  .replace(/^\\.\\//, '')",
		"  .replace(/^\\/+/, '')",
		"  .replace(/\\/\\.\\//g, '/')",
		"  .replace(/\\/$/, '');",
		"let languageValue = 'en';",
		"function getLanguage() { return languageValue; }",
		"getLanguage.set = (value) => { languageValue = value; };",
		"const localizedMonths = {",
		"  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],",
		"  fr: ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'],",
		"  frShort: ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'],",
		"};",
		"const localizedWeekdays = {",
		"  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],",
		"  fr: ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'],",
		"};",
		"let localeValue = 'en';",
		"const momentDate = (date, initialLocale = localeValue) => {",
		"  let dateLocale = initialLocale;",
		"  const value = {",
		"  isValid: () => !Number.isNaN(date.getTime()),",
		"  toDate: () => new Date(date),",
		"  month: () => date.getMonth(),",
		"  locale: (nextLocale) => { if (typeof nextLocale !== 'string') return dateLocale; dateLocale = nextLocale; return value; },",
		"  format: (format = 'YYYY-MM-DD') => String(format).replace(/YYYY|MMMM|dddd|MM|DD|HH|mm|ss|M|D/g, (token) => {",
		"    const months = localizedMonths[dateLocale] ?? localizedMonths.en;",
		"    const weekdays = localizedWeekdays[dateLocale] ?? localizedWeekdays.en;",
		"    const values = {",
		"      YYYY: String(date.getFullYear()),",
		"      HH: String(date.getHours()).padStart(2, '0'),",
		"      mm: String(date.getMinutes()).padStart(2, '0'),",
		"      ss: String(date.getSeconds()).padStart(2, '0'),",
		"      MMMM: months[date.getMonth()],",
		"      dddd: weekdays[date.getDay()],",
		"      MM: String(date.getMonth() + 1).padStart(2, '0'),",
		"      DD: String(date.getDate()).padStart(2, '0'),",
		"      M: String(date.getMonth() + 1),",
		"      D: String(date.getDate()),",
		"    };",
		"    return values[token] ?? token;",
		"  }),",
		"  };",
		"  return value;",
		"};",
		"const moment = (input = new Date(), formats, strict) => {",
		"  if (localeValue === 'de') {",
		"    const native = require(require.resolve('moment', { paths: [process.cwd()] }));",
		"    require(require.resolve('moment/locale/de', { paths: [process.cwd()] }));",
		"    return native(input, formats, 'de', strict);",
		"  }",
		"  if (strict === true && typeof input === 'string') {",
		"    if (formats === 'YYYY-DDD') {",
		"      const match = input.match(/^(\\d{4})-(\\d{3})$/);",
		"      if (match === null) return momentDate(new Date(Number.NaN));",
		"      return momentDate(new Date(Number(match[1]), 0, Number(match[2])));",
		"    }",
		"    if (formats === 'GGGG-[W]WW-E') {",
		"      const match = input.match(/^(\\d{4})-W(\\d{2})-(\\d)$/);",
		"      if (match === null) return momentDate(new Date(Number.NaN));",
		"      const jan4 = new Date(Number(match[1]), 0, 4);",
		"      const isoWeekday = jan4.getDay() || 7;",
		"      const date = new Date(Number(match[1]), 0, 4 - isoWeekday + 1);",
		"      date.setDate(date.getDate() + (Number(match[2]) - 1) * 7 + Number(match[3]) - 1);",
		"      return momentDate(date);",
		"    }",
		"    const normalized = input.trim().toLowerCase();",
		"    const names = localeValue === 'fr' ? [...localizedMonths.fr, ...localizedMonths.frShort] : [];",
		"    const index = names.indexOf(normalized);",
		"    const monthIndex = index < 0 ? -1 : index % 12;",
		"    return { isValid: () => monthIndex >= 0, month: () => monthIndex };",
		"  }",
		"  const date = input instanceof Date ? input : new Date(input);",
		"  return momentDate(date);",
		"};",
		"moment.locale = (value) => { if (typeof value === 'string') localeValue = value; return localeValue; };",
		"moment.localeData = () => ({",
		"  preparse: (input) => input,",
		"  longDateFormat: (token) => token === 'L' ? (localeValue === 'fr' ? 'DD/MM/YYYY' : 'MM/DD/YYYY') : token,",
		"  weekdaysParse: (input, token, strict) => require(require.resolve('moment', { paths: [process.cwd()] })).localeData(localeValue).weekdaysParse(input, token, strict),",
		"});",
		"moment.parseTwoDigitYear = (year) => Number(year) + (Number(year) > 68 ? 1900 : 2000);",
		"moment.utc = (input) => {",
		"  const match = typeof input === 'string' ? input.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/) : null;",
		"  const date = match === null ? new Date(input) : new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));",
		"  return momentDate(date);",
		"};",
		"function setIcon(el, icon) { if (el && typeof el.setAttr === 'function') el.setAttr('data-icon', icon); return el; }",
		"function addIcon(id, svg) { addIcon.icons[id] = svg; } addIcon.icons = {};",
		"class Notice { constructor(message) { this.message = message; Notice.messages.push(message); } }",
		"Notice.messages = [];",
		"const Platform = { isMobile: false, isDesktop: true };",
		"class Component {",
		"  constructor() { this.children = []; this.cleanups = []; }",
		"  addChild(child) { this.children.push(child); child.load?.(); return child; }",
		"  removeChild(child) { this.children = this.children.filter((item) => item !== child); child.unload?.(); }",
		"  load() { this.onload?.(); }",
		"  unload() { for (const child of [...this.children]) child.unload?.(); for (const cleanup of this.cleanups.splice(0)) cleanup(); this.onunload?.(); }",
		"  register(cleanup) { this.cleanups.push(cleanup); }",
		"  registerEvent() {}",
		"  registerDomEvent(target, type, listener, options) { target?.addEventListener?.(type, listener, options); this.register(() => target?.removeEventListener?.(type, listener, options)); }",
		"}",
		"class Modal { constructor(app) { this.app = app; this.containerEl = app?.workspace?.containerEl ?? {}; this.modalEl = {}; this.contentEl = {}; this.titleEl = { setText() {} }; } open() {} close() {} }",
		"class Menu { constructor() { this.shownEvents = []; } showAtMouseEvent(event) { this.shownEvents.push(event); return this; } }",
		"class ItemView extends Component { constructor(leaf) { super(); this.leaf = leaf; this.app = leaf?.app; this.containerEl = leaf?.containerEl ?? {}; this.contentEl = this.containerEl; } addAction() { return null; } onPaneMenu() {} getState() { return {}; } async setState() {} }",
		"class WorkspaceMobileDrawer { constructor() { this.collapsed = true; } expand() { this.collapsed = false; } collapse() { this.collapsed = true; } toggle() { this.collapsed = !this.collapsed; } }",
		"class WorkspaceSidedock { constructor() { this.collapsed = false; } expand() { this.collapsed = false; } collapse() { this.collapsed = true; } toggle() { this.collapsed = !this.collapsed; } }",
		"class Scope { constructor(parent) { this.parent = parent; } register() {} }",
		"class Plugin extends Component {}",
		"let apiVersion = '1.11.0';",
		"function requireApiVersion(version) { return version.localeCompare(apiVersion, undefined, { numeric: true }) <= 0; }",
		"requireApiVersion.set = (version) => { apiVersion = version; };",
		"class MarkdownView {}",
		"class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = {}; } display() {} hide() {} }",
		"class Setting { constructor(containerEl) { this.containerEl = containerEl; } setName() { return this; } setDesc() { return this; } setHeading() { return this; } setClass() { return this; } addButton(callback) { callback?.({ setButtonText() { return this; }, setCta() { return this; }, onClick() { return this; }, setDisabled() { return this; } }); return this; } addText(callback) { callback?.({ inputEl: { addEventListener() {} }, setValue() { return this; }, onChange() { return this; }, setPlaceholder() { return this; } }); return this; } addToggle(callback) { callback?.({ setValue() { return this; }, onChange() { return this; } }); return this; } addDropdown(callback) { callback?.({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; } }",
		"class SettingGroup { constructor(containerEl) { this.containerEl = containerEl; this.listEl = containerEl.createDiv ? containerEl.createDiv({ cls: 'setting-items' }) : containerEl; } setHeading(text) { new Setting(this.containerEl).setName(text).setHeading(); return this; } addClass(...names) { this.listEl.classList?.add(...names); return this; } }",
		"class AbstractInputSuggest { constructor(app, inputEl) { this.app = app; this.inputEl = inputEl; } close() {} }",
		"function getAllTags(cache) { return cache?.allTags ?? []; }",
		"function prepareFuzzySearch(query) { return (text) => String(text).includes(query) ? { score: 0, matches: [] } : null; }",
		"function renderResults(el, text) { el.setText(text); }",
		"class MarkdownRenderer { static async render() {} }",
		"module.exports = { requireApiVersion, MarkdownView, Component, TFile, TExternalFile, TFolder, Vault, normalizePath, moment, getLanguage, setIcon, addIcon, Notice, Platform, Modal, Menu, ItemView, WorkspaceMobileDrawer, WorkspaceSidedock, Scope, Plugin, PluginSettingTab, Setting, SettingGroup, AbstractInputSuggest, getAllTags, prepareFuzzySearch, renderResults, MarkdownRenderer };",
	].join("\n");
}
