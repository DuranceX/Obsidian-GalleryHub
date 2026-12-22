/** 与 docs/03-数据设计.md 对应的类型契约 */

export type ItemType = "image" | "video" | "audio" | "link" | "note";

/** 插件颜色模式 */
export type ColorMode = "light" | "dark" | "follow";

/** 画廊排序方式(页面内选择,非设置项) */
export type SortMode =
  | "created-desc"
  | "created-asc"
  | "title-asc"
  | "rating-desc"
  | "type";

export interface GalleryHubSettings {
  colorMode: ColorMode;
  /** 主题强调色(hex,如 "#e8b04b");空 = 用当前明暗主题的默认强调色 */
  accentColor: string;
  /** 界面语言:auto = 跟随 Obsidian */
  language: "auto" | "zh" | "en";
  /** 数据文件夹(仓库相对路径):在此目录下初始化 gallery.json 与 assets/,默认 "GalleryHub" */
  dataFolder: string;
  /** 侧边栏模块开关 */
  showFolders: boolean;
  showBoards: boolean;
  showTypes: boolean;
  showRatings: boolean;
  showTags: boolean;
  /** 物理删除时跳过二次确认 */
  skipDeleteConfirm: boolean;
  /** 导入外部视觉资产时，以原始文件名保存；重名时自动编号 */
  preserveOriginalFileName: boolean;
  /** AI 辅助使用的接口协议 */
  aiProvider: AiProvider;
  /** 接口地址;空 = 该协议的官方地址 */
  aiBaseUrl: string;
  /** API key 在 Obsidian 密钥存储里的名称(不保存 key 本身,data.json 会随仓库同步) */
  aiApiKeySecret: string;
  /** 模型 id */
  aiModel: string;
  /** 以流式接口请求(结果仍在全部返回后一次性显示) */
  aiStream: boolean;
}

/** AI 辅助接口协议 */
export type AiProvider = "anthropic" | "openai-responses" | "openai-chat";

export const AI_PROVIDERS: AiProvider[] = ["anthropic", "openai-responses", "openai-chat"];

export const DEFAULT_SETTINGS: GalleryHubSettings = {
  aiProvider: "anthropic",
  aiBaseUrl: "",
  aiApiKeySecret: "",
  aiModel: "",
  aiStream: false,
  colorMode: "dark",
  accentColor: "",
  language: "auto",
  dataFolder: "GalleryHub",
  showFolders: true,
  showBoards: true,
  showTypes: true,
  showRatings: true,
  showTags: true,
  skipDeleteConfirm: false,
  preserveOriginalFileName: false,
};

export interface GenMeta {
  prompt: string;
  negativePrompt: string;
  model: string;
  seed: string;
  steps: number | null;
  cfg: number | null;
  sampler: string;
  size: string;
  extra: Record<string, unknown>;
}

export interface LayoutPos {
  x: number;
  y: number;
  w: number;
  h: number | null;
  z: number;
}

export type SystemFilePlatform = "windows" | "macos" | "linux";

export interface SystemFileId {
  volumeId: string;
  fileId: string;
}

export type SystemFileIds = Partial<
  Record<SystemFilePlatform, SystemFileId>
>;

export interface GalleryItem {
  id: string;
  type: ItemType;
  createdAt: string;
  modifiedAt: string;
  /** image/video/audio:复制进 assets 后的仓库相对路径 */
  path?: string;
  /** link:目标地址,可为 http(s) 网址 / 仓库相对路径 / 系统绝对路径 */
  url?: string;
  /** link 可选封面图（http/https 图片 URL） */
  coverUrl?: string;
  /** link/note 等无物理文件卡片的逻辑归属文件夹
   * (assets 相对路径形式,"" / undefined = 根)。 */
  folder?: string;
  /** 导入前原始文件名 */
  fileName?: string;
  /** 各桌面平台最近一次观察到的本地文件身份。 */
  systemFileIds?: SystemFileIds;
  hash?: string | null;
  /** 原始像素尺寸(导入时捕获,用于瀑布流预留空间防 CLS) */
  w?: number;
  h?: number;
  title: string;
  note: string;
  tags: string[];
  rating: number;
  source: string;
  /** 自定义源文件位置(系统绝对路径或 URL);空 = 默认用库内文件位置 */
  originPath?: string;
  gen: GenMeta;
  layouts: Record<string, LayoutPos>;
}

export interface BoardMeta {
  name: string;
  createdAt: string;
  /** 画布元素(文字/画框),可选字段向后兼容 */
  elements?: BoardElement[];
}

/** 画布上的注释元素 */
export interface BoardElement {
  id: string;
  kind: "text" | "frame" | "script";
  x: number;
  y: number;
  w: number;
  /** frame: 高度;script: 0 = 随内容自适应;text 不使用 */
  h: number;
  /** text: 文字内容;frame: 框标题;script 不使用 */
  text: string;
  /** script: 相对 {数据文件夹}/scripts 的脚本路径 */
  script?: string;
  /** script: 各输入项的当前值(按输入 id) */
  values?: Record<string, string | number | boolean | string[]>;
  /** 颜色(色板 key 或 CSS 颜色),空 = 默认(文字随主题/框用琥珀) */
  color?: string;
  /** 文字元素字号(px),缺省 18 */
  fontSize?: number;
  /** 文字加粗 */
  bold?: boolean;
}

/** 画布元素预设色板:[色值, 词典 key];"" = 默认色 */
export const ELEMENT_COLORS: Array<[string, ColorNameKey]> = [
  ["", "colorDefault"],
  ["#e8b04b", "colorAmber"],
  ["#e06c5b", "colorCrimson"],
  ["#6fbf73", "colorPine"],
  ["#5b9dd9", "colorLake"],
  ["#a06cd5", "colorWisteria"],
  ["#d95b9a", "colorPeach"],
  ["#9a9791", "colorAsh"],
];

export type ColorNameKey =
  | "colorDefault"
  | "colorAmber"
  | "colorCrimson"
  | "colorPine"
  | "colorLake"
  | "colorWisteria"
  | "colorPeach"
  | "colorAsh";

export interface GalleryData {
  version: number;
  /** assets 媒体哈希索引的迁移版本；缺失表示尚未补全存量哈希。 */
  assetHashIndexVersion?: number;
  boards: Record<string, BoardMeta>;
  items: GalleryItem[];
}

export const SCHEMA_VERSION = 1;
export const ASSET_HASH_INDEX_VERSION = 1;

export function emptyGen(): GenMeta {
  return {
    prompt: "",
    negativePrompt: "",
    model: "",
    seed: "",
    steps: null,
    cfg: null,
    sampler: "",
    size: "",
    extra: {},
  };
}

import { t } from "./i18n";

export function emptyData(): GalleryData {
  return {
    version: SCHEMA_VERSION,
    assetHashIndexVersion: ASSET_HASH_INDEX_VERSION,
    boards: {
      "b-default": { name: t("defaultBoard"), createdAt: new Date().toISOString() },
    },
    items: [],
  };
}

const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg"];
const VIDEO_EXTS = ["mp4", "webm", "mov", "m4v", "ogv"];
const AUDIO_EXTS = ["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus"];

export function typeFromExt(ext: string): ItemType | null {
  const e = ext.toLowerCase();
  if (IMAGE_EXTS.includes(e)) return "image";
  if (VIDEO_EXTS.includes(e)) return "video";
  if (AUDIO_EXTS.includes(e)) return "audio";
  return null;
}

export function newId(): string {
  // 8 位 base36,无第三方依赖
  let s = "";
  while (s.length < 8) s += Math.random().toString(36).slice(2);
  return s.slice(0, 8);
}
