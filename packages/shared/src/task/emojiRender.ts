import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "fs-extra";
import { XMLParser } from "fast-xml-parser";
import { compile as compileAss } from "ass-compiler";
import { parseSync, stringifySync } from "subtitle";
import killTree from "tree-kill";
import { RGB2BGR, deleteFile, getTempPath, uuid } from "../utils/index.js";
import log from "../utils/log.js";
import { TaskType } from "../enum.js";
import { AbstractTask, taskQueue } from "./core/index.js";

import type { DanmuConfig, FfmpegOptions, SubtitleOptions } from "@biliLive-tools/types";

export interface EmojiRenderEnvironment {
  rendererDir: string;
  pythonPath: string;
  scriptPath: string;
  ffmpegPath: string;
  ffprobePath: string;
}

export interface ResolveEmojiEnvironmentOptions {
  rendererPath?: string;
  pythonPath?: string;
  scriptPath?: string;
  ffmpegPath: string;
  ffprobePath: string;
}

export interface EmojiRenderTaskOptions {
  name: string;
  outputPath: string;
  videoPath: string;
  xmlPath?: string;
  assPath?: string;
  subtitlePath?: string;
  subtitleOptions?: SubtitleOptions;
  /** biliLive-tools 弹幕预设，用于覆盖 EmojiDMRender 的弹幕字体、字号、粗体等样式 */
  danmuConfig?: DanmuConfig;
  clipStart: number;
  clipEnd: number;
  ffmpegOptions: FfmpegOptions;
  override: boolean;
  removeSubtitle?: boolean;
  environment: EmojiRenderEnvironment;
}

interface EmojiAsset {
  url: string;
  name?: string;
  width?: number;
  height?: number;
}

interface EmojiExtractedInfo {
  wholeUrl?: string;
  wholeAsset?: EmojiAsset;
  inline: Record<string, string>;
}

interface JsonlEvent {
  type: string;
  received_at: number;
  [key: string]: unknown;
}

interface EmojiRenderEvents {
  platform: string;
  events: JsonlEvent[];
  inlineEmojis: Map<string, string>;
}

const ADAPTER_SCRIPT_NAME = "emoji_dm_render_adapter.py";
const MAX_EMOJI_BYTES = 10 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set([".png", ".webp", ".gif"]);

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getResourcesPath(): string | undefined {
  return (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
}

function isEmojiRendererDir(dir: string): boolean {
  return (
    isFile(path.join(dir, "DMR", "Render", "engines", "cpu_render.py")) &&
    isFile(path.join(dir, "DMR", "Config", "default.yml"))
  );
}

/** 允许用户从资源管理器“复制为路径”后直接粘贴（带引号）。 */
function stripPathQuotes(value: string | undefined): string {
  return String(value ?? "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
}

function findEmojiRendererDir(configured?: string): string | undefined {
  const candidates: string[] = [];
  const push = (value: string | undefined) => {
    const normalized = stripPathQuotes(value);
    if (normalized) candidates.push(path.resolve(normalized));
  };
  push(configured);
  push(process.env.EMOJI_DM_RENDER_PATH);
  const starts = [process.cwd(), path.dirname(process.execPath)];
  const resourcesPath = getResourcesPath();
  if (resourcesPath) starts.push(resourcesPath);
  for (const start of starts) {
    let dir = path.resolve(start);
    for (let i = 0; i < 8; i++) {
      candidates.push(path.join(dir, "EmojiDMRender"));
      candidates.push(path.resolve(dir, "..", "EmojiDMRender"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return Array.from(new Set(candidates)).find(isEmojiRendererDir);
}

function isPythonExecutable(candidate: string): boolean {
  try {
    const result = spawnSync(candidate, ["--version"], {
      windowsHide: true,
      timeout: 5000,
      stdio: "ignore",
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

function findPythonPath(configured: string | undefined, rendererDir: string): string {
  const isWin = process.platform === "win32";
  const venvCandidates = isWin
    ? [
        path.join(rendererDir, "venv", "Scripts", "python.exe"),
        path.join(rendererDir, ".venv", "Scripts", "python.exe"),
        path.join(rendererDir, "python", "python.exe"),
      ]
    : [
        path.join(rendererDir, "venv", "bin", "python"),
        path.join(rendererDir, ".venv", "bin", "python"),
      ];
  const candidates = [
    configured,
    process.env.EMOJI_DM_RENDER_PYTHON,
    ...venvCandidates,
    "python",
    "python3",
  ]
    .map((value) => stripPathQuotes(value))
    .filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (isPythonExecutable(candidate)) return candidate;
  }
  throw new Error(
    "未找到可用的 Python 环境。请在“设置-切片”中配置 EmojiDMRender 的 Python 路径，或为 EmojiDMRender 创建 venv 并安装 requirements.txt",
  );
}

function findAdapterScript(configured?: string): string {
  const candidates: string[] = [];
  const push = (value: string | undefined) => {
    const normalized = stripPathQuotes(value);
    if (normalized) candidates.push(path.resolve(normalized));
  };
  push(configured);
  push(process.env.EMOJI_DM_RENDER_SCRIPT);
  const starts = [process.cwd(), path.dirname(process.execPath)];
  const resourcesPath = getResourcesPath();
  if (resourcesPath) starts.push(resourcesPath);
  for (const start of starts) {
    let dir = path.resolve(start);
    for (let i = 0; i < 8; i++) {
      candidates.push(
        path.join(dir, "packages", "app", "resources", "scripts", ADAPTER_SCRIPT_NAME),
      );
      candidates.push(path.join(dir, "resources", "scripts", ADAPTER_SCRIPT_NAME));
      candidates.push(
        path.join(dir, "app.asar.unpacked", "resources", "scripts", ADAPTER_SCRIPT_NAME),
      );
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  if (resourcesPath) {
    candidates.push(
      path.join(resourcesPath, "app.asar.unpacked", "resources", "scripts", ADAPTER_SCRIPT_NAME),
    );
  }
  const found = Array.from(new Set(candidates)).find(isFile);
  if (!found) throw new Error("未找到 EmojiDMRender 适配脚本，请重新安装或检查应用资源是否完整");
  return found;
}

export function resolveEmojiRenderEnvironment(
  options: ResolveEmojiEnvironmentOptions,
): EmojiRenderEnvironment {
  const rendererDir = findEmojiRendererDir(options.rendererPath);
  if (!rendererDir) {
    throw new Error(
      "未找到 EmojiDMRender。请将 EmojiDMRender 放在 biliLive-tools 同级目录，或在“设置-切片”中配置 EmojiDMRender 目录",
    );
  }
  return {
    rendererDir,
    pythonPath: findPythonPath(options.pythonPath, rendererDir),
    scriptPath: findAdapterScript(options.scriptPath),
    ffmpegPath: options.ffmpegPath,
    ffprobePath: options.ffprobePath,
  };
}

function ensureBracket(name: string): string {
  const value = String(name ?? "").trim();
  if (value.startsWith("[") && value.endsWith("]")) return value;
  return "[" + value + "]";
}

function validUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const url = value.trim();
  return /^https?:\/\//i.test(url) ? url : undefined;
}

function parseJsonObject(value: string): unknown {
  const text = value.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readRawObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = parseJsonObject(value);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return undefined;
}

function readAssetInfo(value: unknown, name?: string): EmojiAsset | undefined {
  if (typeof value === "string") {
    const url = validUrl(value);
    return url ? { url, name } : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const url = validUrl(record.url) ?? validUrl(record.img) ?? validUrl(record.image);
  if (!url) return undefined;
  const width = Number(record.width);
  const height = Number(record.height);
  return {
    url,
    name: typeof record.name === "string" ? record.name : name,
    width: Number.isFinite(width) && width > 0 ? width : undefined,
    height: Number.isFinite(height) && height > 0 ? height : undefined,
  };
}

function addAsset(
  target: Record<string, EmojiAsset>,
  name: string | undefined,
  asset: EmojiAsset | undefined,
  wholeImage?: { value?: string; asset?: EmojiAsset },
) {
  if (!asset) return;
  if (name && name.trim()) {
    const key = ensureBracket(name);
    if (!target[key]) target[key] = { ...asset, name: asset.name ?? key };
    const lowerKey = key.toLowerCase();
    if (!target[lowerKey]) target[lowerKey] = { ...asset, name: asset.name ?? key };
  }
  if (wholeImage && !wholeImage.value) {
    wholeImage.value = asset.url;
    wholeImage.asset = asset;
  }
}

interface RawWalkContext {
  emoticons: Record<string, EmojiAsset>;
  wholeImage: { value?: string; asset?: EmojiAsset };
}

function walkRawEmoticons(value: unknown, context: RawWalkContext, depth = 0) {
  if (depth > 10 || value == null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 1 && trimmed.length < 5_000_000 && /^[\[{]/.test(trimmed)) {
      const parsed = parseJsonObject(trimmed);
      if (parsed !== undefined) walkRawEmoticons(parsed, context, depth + 1);
    }
    return;
  }
  if (Array.isArray(value)) {
    const meta = value[0];
    const name = value[1];
    if (Array.isArray(meta) && meta[12] === 1 && typeof name === "string") {
      const asset = readAssetInfo(meta[13], ensureBracket(name));
      addAsset(context.emoticons, name, asset, context.wholeImage);
    }
    for (const item of value) walkRawEmoticons(item, context, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of ["in_message_emoticon", "inMessageEmoticon", "emots"]) {
    const mapping = record[key];
    if (mapping && typeof mapping === "object" && !Array.isArray(mapping)) {
      for (const [name, info] of Object.entries(mapping as Record<string, unknown>)) {
        addAsset(context.emoticons, name, readAssetInfo(info, name));
      }
    }
  }
  if (record.emoticon && typeof record.emoticon === "object") {
    const asset = readAssetInfo(record.emoticon);
    if (asset) {
      addAsset(context.emoticons, record.name as string | undefined, asset, context.wholeImage);
    }
  }
  for (const [key, item] of Object.entries(record)) {
    if (key.startsWith("[") && key.endsWith("]")) {
      addAsset(context.emoticons, key, readAssetInfo(item, key));
    }
    if (item && typeof item === "object") walkRawEmoticons(item, context, depth + 1);
  }
}

function parseEmoticonsAttribute(value: string | undefined): Record<string, EmojiAsset> {
  const target: Record<string, EmojiAsset> = {};
  if (!value) return target;
  const parsed = parseJsonObject(value);
  if (!parsed) return target;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name : undefined;
      addAsset(target, name, readAssetInfo(record, name));
    }
    return target;
  }
  if (typeof parsed === "object") {
    for (const [name, info] of Object.entries(parsed as Record<string, unknown>)) {
      addAsset(target, name, readAssetInfo(info, name));
    }
  }
  return target;
}

function extractEmojiInfo(attrs: {
  img?: string;
  emoticons?: string;
  raw?: string;
}): EmojiExtractedInfo {
  const emoticons = parseEmoticonsAttribute(attrs.emoticons);
  const context: RawWalkContext = {
    emoticons,
    wholeImage: { value: validUrl(attrs.img) },
  };
  for (const rawValue of [attrs.raw]) {
    if (!rawValue) continue;
    const parsed = parseJsonObject(rawValue);
    if (parsed !== undefined) walkRawEmoticons(parsed, context);
  }
  const wholeUrl = context.wholeImage.value;
  const wholeAsset =
    context.wholeImage.asset ??
    (wholeUrl ? Object.values(emoticons).find((asset) => asset.url === wholeUrl) : undefined);
  const inline: Record<string, string> = {};
  for (const [key, asset] of Object.entries(emoticons)) {
    const name = key.replace(/^\[|\]$/g, "").trim();
    if (name && asset.url) inline[name] = asset.url;
  }
  return { wholeUrl, wholeAsset, inline };
}

function normalizePlatform(platform: unknown): string {
  const text = String(platform ?? "")
    .trim()
    .toLowerCase();
  if (text.includes("douyu")) return "douyu";
  if (text.includes("douyin")) return "douyin";
  if (text.includes("bilibili") || text.includes("b站")) return "bilibili";
  return "bilibili";
}

function parseColorHex(value: unknown): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "ffffff";
  return (Math.trunc(numeric) & 0xffffff).toString(16).padStart(6, "0");
}

function numberValue(value: unknown, fallback?: number): number | undefined {
  if (value === undefined || value === null || value === "") return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function textValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "object" && "#text" in (value as Record<string, unknown>)) {
    return String((value as Record<string, unknown>)["#text"] ?? "").trim();
  }
  return String(value).trim();
}

function collectXmlSections(jObj: any): {
  danmuku: any[];
  sc: any[];
  guard: any[];
  gift: any[];
  platform?: string;
} {
  const sections: { danmuku: any[]; sc: any[]; guard: any[]; gift: any[]; platform?: string } = {
    danmuku: [],
    sc: [],
    guard: [],
    gift: [],
  };
  const visit = (value: any) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "d" && Array.isArray(child)) sections.danmuku = child;
      else if (key === "sc" && Array.isArray(child)) sections.sc = child;
      else if (key === "guard" && Array.isArray(child)) sections.guard = child;
      else if (key === "gift" && Array.isArray(child)) sections.gift = child;
      else if (key === "platform" && typeof child === "string" && !sections.platform) {
        sections.platform = child;
      } else if (child && typeof child === "object") visit(child);
    }
  };
  visit(jObj);
  return sections;
}

export async function buildEmojiRenderEventsFromXml(
  xmlPath: string,
  clipStart: number,
  clipEnd: number,
): Promise<EmojiRenderEvents> {
  const content = await fs.readFile(xmlPath, "utf8");
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    parseTagValue: false,
    isArray: (name) => ["d", "gift", "guard", "sc"].includes(name),
  });
  const parsedXml = parser.parse(content);
  // biliLive-tools 自己录制的 XML 带有 <metadata>，价格以千分之一元记录；
  // 录播姬的 XML 则按录播姬的既有约定处理。
  const ownXml = Boolean(parsedXml?.i?.metadata);
  const sections = collectXmlSections(parsedXml);
  const events: JsonlEvent[] = [];
  const inlineEmojis = new Map<string, string>();
  const clipDuration = Math.max(0, clipEnd - clipStart);

  for (const item of sections.danmuku) {
    const p = String(item["@_p"] ?? "");
    const pParts = p.split(",");
    const ts = Number(pParts[0]);
    if (!Number.isFinite(ts)) continue;
    if (ts < clipStart - 30 || ts >= clipEnd) continue;
    const rawText = textValue(item["#text"]);
    const info = extractEmojiInfo({
      img: item["@_img"],
      emoticons: item["@_emoticons"],
      raw: item["@_raw"] ?? item["@_rawData"],
    });
    for (const [name, url] of Object.entries(info.inline)) inlineEmojis.set(name, url);
    let contentText = rawText;
    let emoticon: Record<string, unknown> | undefined;
    if (info.wholeUrl) {
      let name = rawText;
      if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
      if (!name) name = "表情";
      contentText = "[" + name + "]";
      emoticon = { name, url: info.wholeUrl };
      if (info.wholeAsset?.width) emoticon.width = info.wholeAsset.width;
      if (info.wholeAsset?.height) emoticon.height = info.wholeAsset.height;
    }
    if (!contentText && !emoticon) continue;
    const event: JsonlEvent = {
      type: "danmaku",
      received_at: ts - clipStart,
      uid: String(item["@_uid"] ?? ""),
      uname: String(item["@_user"] ?? ""),
      content: contentText,
      color: parseColorHex(pParts[3]),
    };
    if (emoticon) event.emoticon = emoticon;
    events.push(event);
  }

  for (const item of sections.sc) {
    const ts = numberValue(item["@_ts"]);
    if (ts === undefined || ts < clipStart - 300 || ts >= clipEnd) continue;
    const event: JsonlEvent = {
      type: "superchat",
      received_at: ts - clipStart,
      uid: String(item["@_uid"] ?? ""),
      uname: String(item["@_user"] ?? ""),
      content: textValue(item["#text"]),
    };
    const scPrice = numberValue(item["@_price"]);
    if (scPrice !== undefined) event.price_cny = ownXml ? scPrice / 1000 : scPrice;
    const duration = numberValue(item["@_time"]);
    if (duration !== undefined) event.platform_duration = duration;
    events.push(event);
  }

  for (const item of sections.gift) {
    const ts = numberValue(item["@_ts"]);
    if (ts === undefined || ts < clipStart - 300 || ts >= clipEnd) continue;
    const rawPrice = numberValue(item["@_price"]);
    const giftCount = numberValue(item["@_giftcount"], 1) ?? 1;
    const event: JsonlEvent = {
      type: "gift",
      received_at: ts - clipStart,
      uid: String(item["@_uid"] ?? ""),
      uname: String(item["@_user"] ?? ""),
      gift_name: String(item["@_giftname"] ?? ""),
      gift_count: giftCount,
    };
    if (rawPrice !== undefined) {
      const unitPriceCny = rawPrice / 1000;
      event.unit_price_cny = unitPriceCny;
      event.price_cny = unitPriceCny * giftCount;
    } else {
      const raw = readRawObject(item["@_raw"]);
      const totalCoin = numberValue(raw?.total_coin);
      if (
        raw &&
        String(raw.coin_type ?? "").toLowerCase() !== "silver" &&
        totalCoin !== undefined
      ) {
        const totalCny = totalCoin / 1000;
        event.price_cny = totalCny;
        event.unit_price_cny = totalCny / Math.max(1, giftCount);
      }
    }
    events.push(event);
  }

  for (const item of sections.guard) {
    const ts = numberValue(item["@_ts"]);
    if (ts === undefined || ts < clipStart - 300 || ts >= clipEnd) continue;
    const rawPrice = numberValue(item["@_price"]);
    const level = numberValue(item["@_level"]);
    const guardCount = numberValue(item["@_giftcount"]) ?? numberValue(item["@_count"], 1) ?? 1;
    const guardName = item["@_giftname"]
      ? String(item["@_giftname"])
      : level === 2
        ? "提督"
        : level === 1
          ? "总督"
          : "舰长";
    const event: JsonlEvent = {
      type: "member",
      received_at: ts - clipStart,
      uid: String(item["@_uid"] ?? ""),
      uname: String(item["@_user"] ?? ""),
      member_name: guardName,
      member_count: guardCount,
    };
    if (rawPrice !== undefined) {
      const unitPriceCny = rawPrice / 1000;
      event.member_price = unitPriceCny;
      event.price_cny = unitPriceCny * guardCount;
    } else {
      const raw = readRawObject(item["@_raw"]);
      const rawUnitPrice = numberValue(raw?.price);
      const rawCount = numberValue(raw?.num, guardCount) ?? guardCount;
      if (rawUnitPrice !== undefined) {
        event.member_price = rawUnitPrice / 1000;
        event.price_cny = (rawUnitPrice * rawCount) / 1000;
      }
    }
    events.push(event);
  }

  events.sort((a, b) => a.received_at - b.received_at);
  return {
    platform: normalizePlatform(sections.platform),
    events: events.filter((event) => event.received_at < clipDuration + 1),
    inlineEmojis,
  };
}

export async function buildEmojiRenderEventsFromAss(
  assPath: string,
  clipStart: number,
  clipEnd: number,
): Promise<EmojiRenderEvents> {
  const content = await fs.readFile(assPath, "utf8");
  const assData = compileAss(content, {});
  const events: JsonlEvent[] = [];
  const clipDuration = Math.max(0, clipEnd - clipStart);
  for (const dialogue of assData.dialogues as any[]) {
    const start = Number(dialogue.start);
    const end = Number(dialogue.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end <= clipStart || start >= clipEnd) continue;
    const text = String(
      ((dialogue.slices as any[]) ?? [])
        .flatMap((slice: any) => slice.fragments ?? [])
        .map((fragment: any) => (fragment.drawing ? "" : (fragment.text ?? "")))
        .join(""),
    )
      .replace(/\{[^}]*\}/g, "")
      .replace(/\\h/g, " ")
      .replace(/\\[Nn]/g, " ")
      .replace(/\\([{\\])/g, "$1")
      .trim();
    if (!text) continue;
    const receivedAt = Math.max(0, start - clipStart);
    if (receivedAt >= clipDuration + 1) continue;
    events.push({
      type: "danmaku",
      received_at: receivedAt,
      content: text,
      color: "ffffff",
    });
  }
  events.sort((a, b) => a.received_at - b.received_at);
  return { platform: "bilibili", events, inlineEmojis: new Map() };
}

export function serializeEmojiRenderEvents(data: EmojiRenderEvents): string {
  const lines = [
    JSON.stringify({
      type: "meta",
      schema: 1,
      segment_start_time: 0,
      platform: data.platform,
    }),
    ...data.events.map((event) => JSON.stringify(event)),
  ];
  return lines.join("\n") + "\n";
}

function detectImageExtension(buffer: Buffer): string | undefined {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return ".png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return ".jpg";
  }
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return ".gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  return undefined;
}

function isAllowedEmojiHost(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return (
      host === "hdslb.com" ||
      host.endsWith(".hdslb.com") ||
      host === "biliimg.com" ||
      host.endsWith(".biliimg.com")
    );
  } catch {
    return false;
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

async function loadEmojiImage(url: string, cacheDir: string): Promise<Buffer | null> {
  if (!isAllowedEmojiHost(url)) {
    log.warn("跳过非 B 站表情图片地址:", url);
    return null;
  }
  await fs.ensureDir(cacheDir);
  const hash = crypto.createHash("sha256").update(url).digest("hex");
  const cachePath = path.join(cacheDir, hash + ".emoji");
  try {
    if (await fs.pathExists(cachePath)) {
      const cached = await fs.readFile(cachePath);
      if (cached.length > 0 && cached.length <= MAX_EMOJI_BYTES && detectImageExtension(cached)) {
        return cached;
      }
      await fs.remove(cachePath).catch(() => undefined);
    }
  } catch {
    await fs.remove(cachePath).catch(() => undefined);
  }
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (biliLive-tools EmojiDMRender)",
        Referer: "https://live.bilibili.com/",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_EMOJI_BYTES) throw new Error("图片过大");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_EMOJI_BYTES) throw new Error("图片大小无效");
    if (!detectImageExtension(buffer)) throw new Error("不是受支持的图片格式");
    await fs.writeFile(cachePath, buffer);
    return buffer;
  } catch (error) {
    log.warn("下载表情图片失败，将保留原文本:", url, error);
    return null;
  }
}

function safePackName(name: string): string {
  const value = String(name ?? "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\.$/g, "")
    .toLowerCase();
  if (!value || value === "." || value === "..") return "emoji";
  return value;
}

export async function prepareEmojiPack(
  workspace: string,
  rendererDir: string,
  platform: string,
  inlineEmojis: Map<string, string>,
): Promise<void> {
  const targetPack = path.join(workspace, "emoji_pack", platform);
  await fs.ensureDir(targetPack);
  const sourcePack = path.join(rendererDir, "emoji_pack", platform);
  try {
    const entries = (await fs.readdir(sourcePack)) as string[];
    const images = entries.filter((entry) =>
      IMAGE_EXTENSIONS.has(path.extname(entry).toLowerCase()),
    );
    await mapLimit(images, 8, async (entry) => {
      await fs.copy(path.join(sourcePack, entry), path.join(targetPack, entry), {
        overwrite: true,
      });
    });
  } catch {
    // 没有同步过表情包也可以渲染 Unicode Emoji 与 XML 中带 URL 的图片表情。
  }
  const cacheDir = path.join(getTempPath(), "emoji-dm-cache");
  await mapLimit(Array.from(inlineEmojis.entries()), 6, async ([name, url]) => {
    const buffer = await loadEmojiImage(url, cacheDir);
    if (!buffer) return;
    const extension = detectImageExtension(buffer);
    if (!extension) return;
    await fs.writeFile(path.join(targetPack, safePackName(name) + extension), buffer);
  });
}

export function retimeSrtToClip(srtContent: string, clipStart: number): string {
  const startMs = Math.round(clipStart * 1000);
  const nodes = parseSync(srtContent);
  const clipped: typeof nodes = [];
  for (const node of nodes) {
    if (node.type !== "cue") continue;
    const endMs = Math.min(node.data.end, startMs + 24 * 3600 * 1000);
    const from = Math.max(node.data.start, startMs) - startMs;
    const to = endMs - startMs;
    if (from < to) {
      clipped.push({
        ...node,
        data: { ...node.data, start: from, end: to },
      });
    }
  }
  return stringifySync(clipped, { format: "SRT" });
}

function buildSubtitleForceStyle(options?: SubtitleOptions): string {
  if (!options) return "";
  const forceStyle: string[] = [];
  if (options.fontName) forceStyle.push("FontName=" + options.fontName);
  if (options.fontSize) forceStyle.push("FontSize=" + options.fontSize);
  if (options.primaryColour) {
    forceStyle.push("PrimaryColour=&H" + RGB2BGR(options.primaryColour).replace("#", ""));
  }
  if (options.outlineColour) {
    forceStyle.push("OutlineColour=&H" + RGB2BGR(options.outlineColour).replace("#", ""));
  }
  if (options.backColour) {
    forceStyle.push("BackColour=&H" + RGB2BGR(options.backColour).replace("#", ""));
  }
  if (options.bold !== undefined) forceStyle.push("Bold=" + options.bold);
  if (options.italic !== undefined) forceStyle.push("Italic=" + options.italic);
  if (options.underline !== undefined) forceStyle.push("Underline=" + options.underline);
  if (options.outline) forceStyle.push("Outline=" + options.outline);
  if (options.shadow) forceStyle.push("Shadow=" + options.shadow);
  if (options.alignment) forceStyle.push("Alignment=" + options.alignment);
  if (options.marginL) forceStyle.push("MarginL=" + options.marginL);
  if (options.marginR) forceStyle.push("MarginR=" + options.marginR);
  if (options.marginV) forceStyle.push("MarginV=" + options.marginV);
  return forceStyle.join(",");
}

export function buildEmojiRenderArgsOverrides(
  ffmpegOptions: FfmpegOptions,
): Record<string, unknown> {
  const encoder = String(ffmpegOptions.encoder ?? "");
  const overrides: Record<string, unknown> = {
    video_codec: /(265|hevc)/i.test(encoder) ? "h265" : "h264",
    use_gpu_encode: /nvenc/i.test(encoder),
    audio_mode: ffmpegOptions.audioCodec === "copy" ? "copy" : "aac",
  };
  if (
    ["ABR", "CBR", "VBR"].includes(String(ffmpegOptions.bitrateControl ?? "")) &&
    Number(ffmpegOptions.bitrate) > 0
  ) {
    overrides.video_bitrate = String(ffmpegOptions.bitrate) + "K";
  }
  if (Number(ffmpegOptions.fps) > 0) {
    overrides.fps = Number(ffmpegOptions.fps);
  }
  if (ffmpegOptions.resetResolution === true) {
    // 只有预设明确要求改分辨率时才覆盖 EmojiDMRender 的画布设置；
    // 未设置时沿用 EmojiDMRender 自己的 render_args（默认会补到 1080p）。
    const is1080pTarget =
      (Number(ffmpegOptions.resolutionWidth) === 1920 &&
        Number(ffmpegOptions.resolutionHeight) === 1080) ||
      (Number(ffmpegOptions.resolutionWidth) === 1080 &&
        Number(ffmpegOptions.resolutionHeight) === 1920);
    overrides.rescale_to_1080p = is1080pTarget;
  }
  return overrides;
}

export class EmojiRenderTask extends AbstractTask {
  type = TaskType.ffmpeg;
  private options: EmojiRenderTaskOptions;
  private currentChild?: ChildProcess;
  private canceled = false;
  private workspace?: string;

  constructor(options: EmojiRenderTaskOptions) {
    super();
    this.options = options;
    this.name = options.name;
    this.output = options.outputPath;
    this.action = ["kill", "interrupt"];
  }

  exec() {
    if (this.status !== "pending") return;
    this.status = "running";
    this.startTime = Date.now();
    this.progress = 0;
    this.custsomProgressMsg = "正在准备 EmojiDMRender...";
    this.emitter.emit("task-start", { taskId: this.taskId });
    void this.run();
  }

  pause() {
    return false;
  }

  resume() {
    return false;
  }

  interrupt() {
    return this.kill();
  }

  kill() {
    if (this.status === "completed" || this.status === "error" || this.status === "canceled")
      return;
    log.warn("emoji render task " + this.taskId + " canceled");
    this.canceled = true;
    this.status = "canceled";
    this.custsomProgressMsg = "";
    this.endTime = Date.now();
    const pid = this.currentChild?.pid;
    if (pid) {
      killTree(pid, "SIGKILL", () => undefined);
    }
    this.emitter.emit("task-cancel", { taskId: this.taskId, autoStart: true });
    return true;
  }

  private setProgress(progress: number, message?: string) {
    const next = Math.max(0, Math.min(100, progress));
    const changed =
      next !== this.progress || (message !== undefined && message !== this.custsomProgressMsg);
    this.progress = next;
    if (message !== undefined) this.custsomProgressMsg = message;
    if (changed) this.emitter.emit("task-progress", { taskId: this.taskId });
  }

  private spawnAndWait(
    command: string,
    args: string[],
    options: {
      cwd: string;
      onStdout?: (line: string) => void;
      onStderr?: (line: string) => void;
    },
  ): Promise<{ code: number; stderr: string }> {
    return new Promise((resolve, reject) => {
      if (this.canceled) {
        reject(new Error("任务已取消"));
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.currentChild = child;
      let stderr = "";
      let stdoutBuffer = "";
      let stderrBuffer = "";
      const emitLines = (buffer: string, chunk: string, callback?: (line: string) => void) => {
        let next = buffer + chunk;
        let index = next.indexOf("\n");
        while (index >= 0) {
          const line = next.slice(0, index).replace(/\r$/, "");
          next = next.slice(index + 1);
          callback?.(line);
          index = next.indexOf("\n");
        }
        return next;
      };
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdoutBuffer = emitLines(stdoutBuffer, chunk, options.onStdout);
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-8000);
        stderrBuffer = emitLines(stderrBuffer, chunk, options.onStderr);
      });
      child.on("error", (error) => {
        if (this.currentChild === child) this.currentChild = undefined;
        reject(error);
      });
      child.on("close", (code) => {
        if (this.currentChild === child) this.currentChild = undefined;
        if (stdoutBuffer) options.onStdout?.(stdoutBuffer);
        if (stderrBuffer) options.onStderr?.(stderrBuffer);
        resolve({ code: code ?? -1, stderr });
      });
    });
  }

  private async run() {
    const options = this.options;
    const env = options.environment;
    try {
      const workspace = path.join(getTempPath(), "emoji-render-" + uuid());
      this.workspace = workspace;
      await fs.ensureDir(workspace);
      if (!(await fs.pathExists(options.videoPath))) throw new Error("输入视频不存在");
      if (!options.override && (await fs.pathExists(options.outputPath))) {
        throw new Error(options.outputPath + "文件已存在");
      }
      if (options.override) await fs.remove(options.outputPath).catch(() => undefined);
      const clipStart = Math.max(0, options.clipStart);
      const clipEnd = Math.max(clipStart + 0.01, options.clipEnd);
      const duration = clipEnd - clipStart;

      this.setProgress(1, "正在准备 EmojiDMRender 弹幕数据...");
      const data = options.xmlPath
        ? await buildEmojiRenderEventsFromXml(options.xmlPath, clipStart, clipEnd)
        : options.assPath
          ? await buildEmojiRenderEventsFromAss(options.assPath, clipStart, clipEnd)
          : { platform: "bilibili", events: [], inlineEmojis: new Map<string, string>() };
      const eventsPath = path.join(workspace, "events.jsonl");
      await fs.writeFile(eventsPath, serializeEmojiRenderEvents(data), "utf8");
      await prepareEmojiPack(workspace, env.rendererDir, data.platform, data.inlineEmojis);

      let subtitleFilter = "";
      if (options.subtitlePath && (await fs.pathExists(options.subtitlePath))) {
        const srtContent = await fs.readFile(options.subtitlePath, "utf8");
        const retimed = retimeSrtToClip(srtContent, clipStart);
        if (retimed.trim()) {
          await fs.writeFile(path.join(workspace, "subtitle.srt"), retimed, "utf8");
          const forceStyle = buildSubtitleForceStyle(options.subtitleOptions);
          subtitleFilter =
            "subtitles=subtitle.srt" + (forceStyle ? ":force_style='" + forceStyle + "'" : "");
        }
      }

      this.setProgress(2, "正在裁剪切片...");
      const clipPath = path.join(workspace, "clip.mp4");
      const trimArgs = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-progress",
        "pipe:1",
        "-nostats",
        "-y",
      ];
      if (clipStart > 0) trimArgs.push("-ss", clipStart.toFixed(3));
      trimArgs.push("-i", path.resolve(options.videoPath), "-t", duration.toFixed(3));
      if (subtitleFilter) trimArgs.push("-vf", subtitleFilter);
      trimArgs.push(
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-sn",
        "-dn",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "10",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "320k",
        clipPath,
      );
      let trimError = "";
      const trimResult = await this.spawnAndWait(env.ffmpegPath, trimArgs, {
        cwd: workspace,
        onStdout: (line) => {
          const match = line.match(/^out_time_(?:us|ms)=(\d+)/);
          if (!match) return;
          const seconds = Number(match[1]) / 1_000_000;
          const pct = Math.max(0, Math.min(1, seconds / duration)) * 8;
          this.setProgress(pct, "正在裁剪切片...");
        },
        onStderr: (line) => {
          if (line.trim()) trimError = line;
          log.debug("[EmojiDMRender trim]", line);
        },
      });
      if (this.canceled) return;
      if (trimResult.code !== 0 || !(await fs.pathExists(clipPath))) {
        throw new Error("裁剪切片失败: " + (trimError || "ffmpeg exit " + trimResult.code));
      }

      this.setProgress(8, "正在使用 EmojiDMRender 渲染彩色弹幕...");
      const adapterConfigPath = path.join(workspace, "render-config.json");
      await fs.writeJson(adapterConfigPath, {
        renderer_dir: env.rendererDir,
        video: clipPath,
        events: eventsPath,
        output: path.resolve(options.outputPath),
        engine: "auto",
        ffmpeg_path: env.ffmpegPath,
        ffprobe_path: env.ffprobePath,
        render_args_overrides: buildEmojiRenderArgsOverrides(options.ffmpegOptions),
        danmu_preset: options.danmuConfig ?? null,
      });
      let lastStderr = "";
      let lastAdapterError = "";
      let renderEngineLabel = "";
      const renderResult = await this.spawnAndWait(
        env.pythonPath,
        [env.scriptPath, adapterConfigPath],
        {
          cwd: workspace,
          onStdout: (line) => {
            const engineMatch = line.match(/^ENGINE:(gpu_render|cpu_render)/);
            if (engineMatch) {
              renderEngineLabel = engineMatch[1] === "gpu_render" ? "GPU" : "CPU";
              log.info("[EmojiDMRender] 使用渲染引擎:", engineMatch[1]);
              this.setProgress(this.progress, "EmojiDMRender " + renderEngineLabel + " 渲染中...");
              return;
            }
            const progressMatch = line.match(/^PROGRESS:(\d+(?:\.\d+)?)/);
            if (progressMatch) {
              const pct = Number(progressMatch[1]);
              if (Number.isFinite(pct)) {
                const engineText = renderEngineLabel ? " " + renderEngineLabel : "";
                this.setProgress(
                  8 + Math.max(0, Math.min(100, pct)) * 0.92,
                  "EmojiDMRender" + engineText + " " + Math.round(pct) + "%",
                );
              }
              return;
            }
            if (line.trim()) log.debug("[EmojiDMRender]", line);
          },
          onStderr: (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            lastStderr = trimmed;
            if (trimmed.startsWith("RENDER_FAILED:") || trimmed.startsWith("RENDER_ERROR:")) {
              lastAdapterError = trimmed;
            }
            log.warn("[EmojiDMRender]", trimmed);
          },
        },
      );
      if (this.canceled) return;
      if (renderResult.code !== 0) {
        let message =
          lastAdapterError || lastStderr || "EmojiDMRender 进程退出码 " + renderResult.code;
        if (lastStderr.includes("ModuleNotFoundError")) {
          message = "EmojiDMRender Python 环境缺少依赖，请安装 requirements.txt: " + lastStderr;
        }
        throw new Error(message);
      }
      if (!(await fs.pathExists(options.outputPath))) {
        throw new Error("EmojiDMRender 未生成输出文件");
      }
      this.setProgress(100, "");
      this.status = "completed";
      this.endTime = Date.now();
      this.emitter.emit("task-end", { taskId: this.taskId });
    } catch (error) {
      if (this.canceled || this.status === "canceled") return;
      this.status = "error";
      this.error = String(error instanceof Error ? error.message : error);
      this.custsomProgressMsg = "";
      this.endTime = Date.now();
      log.error("EmojiDMRender task error:", error);
      this.emitter.emit("task-error", { taskId: this.taskId, error: this.error });
    } finally {
      if (this.workspace) {
        await fs.remove(this.workspace).catch(() => undefined);
        this.workspace = undefined;
      }
      if (options.removeSubtitle && options.subtitlePath) {
        await deleteFile(options.subtitlePath).catch(() => undefined);
      }
    }
  }
}

export function addEmojiRenderTask(options: EmojiRenderTaskOptions): EmojiRenderTask {
  const task = new EmojiRenderTask(options);
  taskQueue.addTask(task, false);
  return task;
}
