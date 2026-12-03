import { App, FileSystemAdapter, Platform, normalizePath, parseYaml } from "obsidian";
import { ROOT_DIR } from "./store";
import { t } from "./i18n";

/**
 * 画布脚本卡片的脚本层:
 * - 解析 {数据文件夹}/scripts 下脚本头部的 `/// galleryhub` 元数据块
 * - ScriptRegistry 负责列出/缓存脚本声明
 * - ScriptRunner 负责启动/停止子进程并广播运行状态(插件级单例,
 *   与画布 DOM 生命周期解耦,重渲染或切换画布不会中断运行)
 *
 * 头部格式(注释符可为 # // -- ; 等,与 PEP 723 的 `# /// script` 同构):
 *
 *   # /// galleryhub
 *   # name: 视频超分
 *   # description: 把 768p 视频超分到 1080p
 *   # runner: python3            # 可选,缺省按扩展名推断
 *   # inputs:
 *   #   - id: src
 *   #     type: file
 *   #     label: 源视频
 *   #     required: true
 *   #     extensions: [mp4, mov]
 *   # ///
 */

export type ScriptInputType =
  | "text"
  | "textarea"
  | "number"
  | "select"
  | "radio"
  | "checkbox"
  | "toggle"
  | "file"
  | "folder";

export const SCRIPT_INPUT_TYPES: readonly ScriptInputType[] = [
  "text",
  "textarea",
  "number",
  "select",
  "radio",
  "checkbox",
  "toggle",
  "file",
  "folder",
];

export interface ScriptOption {
  value: string;
  label: string;
}

export interface ScriptInput {
  id: string;
  type: ScriptInputType;
  label: string;
  description?: string;
  placeholder?: string;
  required: boolean;
  default?: ScriptValue;
  options: ScriptOption[];
  /** number */
  min?: number;
  max?: number;
  step?: number;
  /** file:允许的扩展名(不含点,小写) */
  extensions?: string[];
  /** file/folder:是否多选(min/max 此时表示数量范围) */
  multiple?: boolean;
  /** text/textarea:启用 AI 辅助 */
  assist?: ScriptAssist;
}

export interface ScriptAssist {
  /** 写法规范文件(相对 scripts 目录),全文作为 AI 的参考资料 */
  guide?: string;
  /** 一并交给 AI 的其他输入项 id;其中的图片文件会作为参考图附上 */
  context: string[];
}

export interface ScriptSpec {
  /** 相对 scripts 目录的路径(正斜杠) */
  path: string;
  name: string;
  description: string;
  /** 解释器命令(不含脚本路径);空数组 = 直接执行脚本 */
  runner: string[];
  inputs: ScriptInput[];
}

export type ScriptValue = string | number | boolean | string[];

/** 脚本目录(仓库相对路径),随数据文件夹设置变化 */
export function scriptsDir(): string {
  return normalizePath(`${ROOT_DIR}/scripts`);
}

// ================= 头部解析 =================

const HEADER_OPEN = /^(\s*)(#|\/\/|--|;|::|REM\b|')\s*\/\/\/\s*galleryhub\s*$/i;

/** 从脚本源码中取出 `/// galleryhub` 块的 YAML 文本;无块返回 null */
export function extractHeader(source: string): string | null {
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER_OPEN.exec(lines[i]);
    if (!m) continue;
    const prefix = m[2];
    const body: string[] = [];
    const closeRe = new RegExp(`^\\s*${escapeRe(prefix)}\\s*///\\s*$`, "i");
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (closeRe.test(line)) return body.join("\n");
      const trimmed = line.replace(/^\s*/, "");
      if (!trimmed.toUpperCase().startsWith(prefix.toUpperCase())) {
        throw new Error(t("scriptHeaderBadLine", { n: j + 1 }));
      }
      // 去掉注释符及其后的一个空格,保留 YAML 缩进
      let rest = trimmed.slice(prefix.length);
      if (rest.startsWith(" ")) rest = rest.slice(1);
      body.push(rest);
    }
    throw new Error(t("scriptHeaderUnclosed"));
  }
  return null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DEFAULT_RUNNERS: Record<string, string[]> = {
  py: ["python3"],
  js: ["node"],
  mjs: ["node"],
  cjs: ["node"],
  ts: ["npx", "tsx"],
  sh: ["bash"],
  bash: ["bash"],
  zsh: ["zsh"],
  rb: ["ruby"],
  pl: ["perl"],
  ps1: ["powershell", "-ExecutionPolicy", "Bypass", "-File"],
  bat: ["cmd", "/c"],
  cmd: ["cmd", "/c"],
};

function defaultRunner(path: string): string[] {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "py" && Platform.isWin) return ["python"];
  return DEFAULT_RUNNERS[ext] ?? [];
}

/** 把一行命令拆成参数,支持双引号/单引号包裹含空格的路径 */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function asString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return String(v);
}

function parseOptions(raw: unknown, inputId: string): ScriptOption[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(t("scriptOptionsNotList", { id: inputId }));
  return raw.map((o) => {
    if (o !== null && typeof o === "object") {
      const obj = o as Record<string, unknown>;
      const value = asString(obj.value ?? obj.label);
      if (value === undefined) throw new Error(t("scriptOptionsNotList", { id: inputId }));
      return { value, label: asString(obj.label) ?? value };
    }
    const value = String(o);
    return { value, label: value };
  });
}

function parseInput(raw: unknown, index: number): ScriptInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(t("scriptInputNotObject", { n: index + 1 }));
  }
  const r = raw as Record<string, unknown>;
  const id = asString(r.id)?.trim();
  if (!id || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)) {
    throw new Error(t("scriptInputBadId", { n: index + 1 }));
  }
  const type = (asString(r.type)?.trim().toLowerCase() || "text") as ScriptInputType;
  if (!SCRIPT_INPUT_TYPES.includes(type)) {
    throw new Error(
      t("scriptInputBadType", { id, type, types: SCRIPT_INPUT_TYPES.join(", ") })
    );
  }
  const options = parseOptions(r.options, id);
  if ((type === "select" || type === "radio" || type === "checkbox") && !options.length) {
    throw new Error(t("scriptInputNeedsOptions", { id, type }));
  }
  const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : undefined);
  let def: ScriptValue | undefined;
  if (r.default !== undefined && r.default !== null) {
    if (Array.isArray(r.default)) def = r.default.map(String);
    else if (typeof r.default === "number" || typeof r.default === "boolean") def = r.default;
    else def = String(r.default);
  }
  const exts = Array.isArray(r.extensions)
    ? r.extensions.map((e) => String(e).replace(/^\./, "").toLowerCase()).filter(Boolean)
    : undefined;
  return {
    id,
    type,
    label: asString(r.label) ?? id,
    description: asString(r.description),
    placeholder: asString(r.placeholder),
    required: r.required === true,
    default: def,
    options,
    min: num(r.min),
    max: num(r.max),
    step: num(r.step),
    extensions: exts?.length ? exts : undefined,
    multiple: r.multiple === true,
    assist: parseAssist(r.assist, type),
  };
}

/** assist: true 或 {guide, context};只对 text/textarea 生效 */
function parseAssist(raw: unknown, type: ScriptInputType): ScriptAssist | undefined {
  if (!raw || (type !== "text" && type !== "textarea")) return undefined;
  if (raw === true) return { context: [] };
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const context = Array.isArray(r.context) ? r.context.map(String).filter(Boolean) : [];
  return { guide: asString(r.guide)?.trim() || undefined, context };
}

/** 解析脚本源码为声明;无 galleryhub 头返回 null,格式错误抛出带说明的异常 */
export function parseScriptSpec(path: string, source: string): ScriptSpec | null {
  const yaml = extractHeader(source);
  if (yaml === null) return null;
  let meta: unknown;
  try {
    meta = yaml.trim() ? parseYaml(yaml) : {};
  } catch (e) {
    throw new Error(t("scriptHeaderYaml", { msg: (e as Error).message }));
  }
  if (meta === null || meta === undefined) meta = {};
  if (typeof meta !== "object" || Array.isArray(meta)) {
    throw new Error(t("scriptHeaderNotMap"));
  }
  const m = meta as Record<string, unknown>;
  const rawInputs = m.inputs ?? [];
  if (!Array.isArray(rawInputs)) throw new Error(t("scriptInputsNotList"));
  const inputs = rawInputs.map(parseInput);
  const seen = new Set<string>();
  for (const inp of inputs) {
    if (seen.has(inp.id)) throw new Error(t("scriptInputDupId", { id: inp.id }));
    seen.add(inp.id);
  }
  let runner: string[];
  if (Array.isArray(m.runner)) runner = m.runner.map(String);
  else if (typeof m.runner === "string" && m.runner.trim()) runner = splitCommand(m.runner.trim());
  else runner = defaultRunner(path);
  const fileName = path.split("/").pop() ?? path;
  return {
    path,
    name: asString(m.name)?.trim() || fileName,
    description: asString(m.description)?.trim() ?? "",
    runner,
    inputs,
  };
}

/** 值为列表的输入项:多选组,以及多选的文件/文件夹 */
export function isListInput(inp: ScriptInput): boolean {
  return inp.type === "checkbox" || ((inp.type === "file" || inp.type === "folder") && inp.multiple === true);
}

/** 输入项的初始值(未填写时) */
export function initialValue(inp: ScriptInput): ScriptValue {
  if (inp.default !== undefined) {
    if (isListInput(inp)) {
      return Array.isArray(inp.default) ? inp.default : [String(inp.default)];
    }
    if (inp.type === "toggle") return inp.default === true || inp.default === "true";
    return Array.isArray(inp.default) ? inp.default.join(",") : inp.default;
  }
  if (isListInput(inp)) return [];
  if (inp.type === "toggle") return false;
  if (inp.type === "select" || inp.type === "radio") return inp.options[0]?.value ?? "";
  return "";
}

function isEmpty(v: ScriptValue | undefined): boolean {
  if (v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "string") return v.trim() === "";
  return false;
}

/** 运行前校验;返回第一条错误,通过返回 null */
export function validateValues(
  spec: ScriptSpec,
  values: Record<string, ScriptValue>
): string | null {
  for (const inp of spec.inputs) {
    const v = values[inp.id];
    if (inp.required && isEmpty(v)) return t("scriptRequired", { label: inp.label });
    if (isListInput(inp) && Array.isArray(v)) {
      if (inp.min !== undefined && v.length < inp.min && (inp.required || v.length > 0))
        return t("scriptTooFew", { label: inp.label, n: inp.min });
      if (inp.max !== undefined && v.length > inp.max)
        return t("scriptTooMany", { label: inp.label, n: inp.max });
    }
    if (inp.type === "file" && inp.extensions?.length) {
      const paths = Array.isArray(v) ? v : isEmpty(v) ? [] : [String(v)];
      const bad = paths.find((p) => !hasExtension(p, inp.extensions!));
      if (bad) return t("scriptBadExt", { label: inp.label, exts: inp.extensions.join(", "), name: basename(bad) });
    }
    if (inp.type === "file" || inp.type === "folder") {
      // 只检查绝对路径;仓库相对路径在运行时才解析
      const fs = requireDesktop<{ existsSync(p: string): boolean }>("fs");
      const paths = Array.isArray(v) ? v : isEmpty(v) ? [] : [String(v)];
      const gone = fs && paths.find((p) => /^([a-zA-Z]:[\\/]|\/)/.test(p) && !fs.existsSync(p));
      if (gone) return t("scriptPathMissing", { label: inp.label, name: gone });
    }
    if (inp.type === "number" && !isEmpty(v)) {
      const n = Number(v);
      if (!isFinite(n)) return t("scriptNotNumber", { label: inp.label });
      if (inp.min !== undefined && n < inp.min)
        return t("scriptTooSmall", { label: inp.label, n: inp.min });
      if (inp.max !== undefined && n > inp.max)
        return t("scriptTooLarge", { label: inp.label, n: inp.max });
    }
  }
  return null;
}

export function basename(p: string): string {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
}

export function hasExtension(p: string, exts: string[]): boolean {
  const name = basename(p);
  const dot = name.lastIndexOf(".");
  return dot > 0 && exts.includes(name.slice(dot + 1).toLowerCase());
}

// ================= 桌面能力 =================

type NodeRequire = (mod: string) => unknown;

export function requireDesktop<T>(mod: string): T | null {
  if (!Platform.isDesktopApp) return null;
  const req = (window as unknown as { require?: NodeRequire }).require;
  if (typeof req !== "function") return null;
  try {
    return (req(mod) as T) ?? null;
  } catch {
    return null;
  }
}

/** 当前环境能否执行脚本(桌面端 + 本地文件系统仓库) */
export function canRunScripts(app: App): boolean {
  return (
    Platform.isDesktopApp &&
    app.vault.adapter instanceof FileSystemAdapter &&
    requireDesktop("child_process") !== null
  );
}

interface ElectronDialog {
  showOpenDialog(opts: {
    properties: string[];
    filters?: Array<{ name: string; extensions: string[] }>;
    defaultPath?: string;
  }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

interface ElectronModule {
  remote?: { dialog?: ElectronDialog };
  webUtils?: { getPathForFile(file: File): string };
}

/** 拖入的 File 对应的系统绝对路径;取不到返回 "" */
export function systemPathOfFile(file: File): string {
  const electron = requireDesktop<ElectronModule>("electron");
  try {
    const p = electron?.webUtils?.getPathForFile(file);
    if (p) return p;
  } catch {
    /* 旧版 Electron 没有 webUtils */
  }
  return (file as File & { path?: string }).path ?? "";
}

/** 路径是否为文件夹(桌面端);拿不到 fs 时返回 null */
export function isDirectoryPath(p: string): boolean | null {
  const fs = requireDesktop<{ statSync(p: string): { isDirectory(): boolean } }>("fs");
  if (!fs) return null;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return null;
  }
}

/** 本机绝对路径 → 可在 <img> 中加载的地址(桌面端为 app://…,与仓库内文件同一机制) */
export function localFileUrl(absPath: string): string {
  const norm = absPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return Platform.resourcePathPrefix + encodeURI(norm).replace(/#/g, "%23").replace(/\?/g, "%3F");
}

/**
 * 选择系统文件/文件夹,只返回绝对路径(不复制、不入库)。
 * 优先用 Electron 原生对话框(支持选文件夹);不可用时退回 <input type=file>。
 */
export async function pickSystemPaths(opts: {
  folder: boolean;
  multiple: boolean;
  extensions?: string[];
  defaultPath?: string;
}): Promise<string[]> {
  const electron = requireDesktop<ElectronModule>("electron");
  const dialog = electron?.remote?.dialog;
  if (dialog) {
    const properties = [opts.folder ? "openDirectory" : "openFile"];
    if (opts.multiple) properties.push("multiSelections");
    const res = await dialog.showOpenDialog({
      properties,
      filters:
        !opts.folder && opts.extensions?.length
          ? [{ name: opts.extensions.join(", "), extensions: opts.extensions }]
          : undefined,
      defaultPath: opts.defaultPath || undefined,
    });
    return res.canceled ? [] : res.filePaths;
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = opts.multiple;
    if (opts.folder) input.setAttribute("webkitdirectory", "");
    if (!opts.folder && opts.extensions?.length) {
      input.accept = opts.extensions.map((e) => `.${e}`).join(",");
    }
    const pathOf = systemPathOfFile;
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      if (!files.length) return resolve([]);
      if (opts.folder) {
        // webkitdirectory 返回目录下的文件,目录本身 = 文件路径去掉相对部分
        const f = files[0];
        const full = pathOf(f);
        const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath ?? "";
        const depth = rel.split("/").length - 1;
        const parts = full.split(/[\\/]/);
        return resolve(full ? [parts.slice(0, parts.length - depth).join(full.includes("\\") ? "\\" : "/")] : []);
      }
      resolve(files.map(pathOf).filter(Boolean));
    });
    input.click();
  });
}

// ================= 注册表 =================

export interface ScriptEntry {
  path: string;
  spec: ScriptSpec | null;
  error?: string;
}

/** 列出并缓存 scripts 目录下声明了 galleryhub 头的脚本 */
export class ScriptRegistry {
  private app: App;
  private cache = new Map<string, Promise<ScriptEntry>>();
  private listeners = new Set<(path: string | null) => void>();

  constructor(app: App) {
    this.app = app;
  }

  onChange(fn: (path: string | null) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 脚本目录的绝对路径;非本地文件系统仓库返回 null */
  absDir(): string | null {
    const ad = this.app.vault.adapter;
    return ad instanceof FileSystemAdapter ? ad.getFullPath(scriptsDir()) : null;
  }

  vaultAbs(): string | null {
    const ad = this.app.vault.adapter;
    return ad instanceof FileSystemAdapter ? ad.getBasePath() : null;
  }

  /** 仓库路径变化(增删改名)时调用;不在 scripts 目录下的忽略 */
  handleVaultChange(vaultPath: string): void {
    const dir = scriptsDir() + "/";
    if (!vaultPath.startsWith(dir) && vaultPath !== scriptsDir()) return;
    const rel = vaultPath.slice(dir.length);
    if (rel) this.cache.delete(rel);
    else this.cache.clear();
    for (const fn of this.listeners) fn(rel || null);
  }

  /** 丢弃某个脚本的缓存并通知卡片重读 */
  invalidate(path: string): void {
    this.cache.delete(path);
    for (const fn of this.listeners) fn(path);
  }

  async ensureDir(): Promise<void> {
    const ad = this.app.vault.adapter;
    if (!(await ad.exists(scriptsDir()))) await ad.mkdir(scriptsDir());
  }

  /** 递归列出 scripts 目录下全部文件(相对路径),跳过以 . 或 _ 开头的项 */
  private async listFiles(): Promise<string[]> {
    const ad = this.app.vault.adapter;
    const root = scriptsDir();
    if (!(await ad.exists(root))) return [];
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      const { files, folders } = await ad.list(dir);
      for (const f of files) {
        const name = f.split("/").pop() ?? "";
        if (name.startsWith(".") || name.startsWith("_")) continue;
        out.push(f.slice(root.length + 1));
      }
      for (const d of folders) {
        const name = d.split("/").pop() ?? "";
        if (name.startsWith(".") || name.startsWith("_") || name === "node_modules") continue;
        await walk(d);
      }
    };
    await walk(root);
    return out.sort((a, b) => a.localeCompare(b));
  }

  get(path: string): Promise<ScriptEntry> {
    let p = this.cache.get(path);
    if (!p) {
      p = this.load(path);
      this.cache.set(path, p);
    }
    return p;
  }

  private async load(path: string): Promise<ScriptEntry> {
    const ad = this.app.vault.adapter;
    const full = normalizePath(`${scriptsDir()}/${path}`);
    try {
      if (!(await ad.exists(full))) return { path, spec: null, error: t("scriptMissing", { path }) };
      const stat = await ad.stat(full);
      // 大于 1 MB 的文件不当脚本解析(多半是数据/二进制)
      if (stat && stat.size > 1024 * 1024) return { path, spec: null };
      const src = await ad.read(full);
      return { path, spec: parseScriptSpec(path, src) };
    } catch (e) {
      return { path, spec: null, error: (e as Error).message };
    }
  }

  /** 全部带 galleryhub 头的脚本(含解析出错的,供列表提示) */
  async list(): Promise<ScriptEntry[]> {
    const files = await this.listFiles();
    const entries = await Promise.all(files.map((f) => this.get(f)));
    return entries.filter((e) => e.spec || e.error);
  }
}

// ================= 运行器 =================

export type RunStatus = "idle" | "running" | "success" | "failed" | "stopped";

/** 输出区的一行:err = 来自 stderr 或导入失败;sys = 插件自身产生的提示(非脚本输出) */
export interface RunLine {
  text: string;
  err: boolean;
  sys?: boolean;
}

/** 脚本通过 `::output::` 交回的结果文件 */
export interface ScriptOutputRequest {
  /** 绝对路径(相对路径已按脚本工作目录解析) */
  path: string;
  title?: string;
  note?: string;
  tags?: string[];
  source?: string;
  rating?: number;
  gen?: Record<string, unknown>;
}

/** 输出处理器的上下文:同一次运行的 runId 相同,用于连续排布 */
export interface ScriptRunContext {
  key: string;
  boardId: string;
  elId: string;
  runId: number;
}

/** 由插件注入:导入结果文件并放到画布,返回用于显示的名称;失败抛出异常 */
export type ScriptOutputHandler = (
  ctx: ScriptRunContext,
  req: ScriptOutputRequest
) => Promise<string>;

export interface RunState {
  status: RunStatus;
  /** 最近的输出行(含 stderr,stderr 行带标记) */
  lines: RunLine[];
  /** 本次运行已导入/导入失败的结果文件数 */
  outputs: { imported: number; failed: number };
  /** 0-100;null = 未上报进度 */
  progress: number | null;
  progressText: string;
  startedAt: number | null;
  endedAt: number | null;
  exitCode: number | null;
  /** 启动失败等非脚本输出的错误 */
  error: string;
  /** 已请求停止、等待进程退出 */
  stopping: boolean;
}

const MAX_LINES = 500;
const PROGRESS_RE = /^::progress::\s*(-?\d+(?:\.\d+)?)\s*%?\s*(.*)$/;
const OUTPUT_RE = /^::output::\s*(.+?)\s*$/;

const OUTPUT_META_KEYS = ["title", "note", "source"] as const;

/** 解析 `::output::` 的载荷:纯路径,或带 path 的 JSON 对象 */
export function parseOutputPayload(payload: string): Omit<ScriptOutputRequest, "path"> & { path: string } {
  const raw = payload.trim();
  if (!raw.startsWith("{")) return { path: raw.replace(/^(["'])(.*)\1$/, "$2") };
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error(t("scriptOutputBadJson", { msg: (e as Error).message }));
  }
  const o = obj as Record<string, unknown>;
  if (typeof o.path !== "string" || !o.path.trim()) throw new Error(t("scriptOutputNoPath"));
  const req: ScriptOutputRequest = { path: o.path.trim() };
  for (const k of OUTPUT_META_KEYS) if (typeof o[k] === "string") req[k] = o[k] as string;
  if (Array.isArray(o.tags)) req.tags = o.tags.map(String).filter(Boolean);
  if (typeof o.rating === "number") req.rating = Math.max(0, Math.min(5, Math.round(o.rating)));
  if (o.gen && typeof o.gen === "object" && !Array.isArray(o.gen)) req.gen = o.gen as Record<string, unknown>;
  return req;
}

interface ChildLike {
  pid?: number;
  stdout: { on(ev: "data", fn: (chunk: Buffer) => void): void } | null;
  stderr: { on(ev: "data", fn: (chunk: Buffer) => void): void } | null;
  on(ev: "error", fn: (err: Error) => void): void;
  on(ev: "close", fn: (code: number | null, signal: string | null) => void): void;
  kill(signal?: string): boolean;
}

interface ChildProcessModule {
  spawn(
    cmd: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string | undefined>; detached: boolean; windowsHide: boolean }
  ): ChildLike;
}

interface StringDecoderLike {
  write(b: Buffer): string;
  end(): string;
}

interface Running {
  child: ChildLike;
  stopping: boolean;
  killTimer: number | null;
}

function emptyState(): RunState {
  return {
    status: "idle",
    lines: [],
    progress: null,
    progressText: "",
    startedAt: null,
    endedAt: null,
    exitCode: null,
    error: "",
    stopping: false,
    outputs: { imported: 0, failed: 0 },
  };
}

/**
 * 子进程管理:按 key(boardId:elementId)维护运行状态。
 * 插件级单例,画布销毁/重建不影响运行;插件卸载时 stopAll。
 */
export class ScriptRunner {
  private app: App;
  private registry: ScriptRegistry;
  private runSeq = 0;
  /** 结果文件处理器(插件注入);未注入时 `::output::` 行原样显示 */
  onOutput: ScriptOutputHandler | null = null;
  private states = new Map<string, RunState>();
  private running = new Map<string, Running>();
  private listeners = new Map<string, Set<(s: RunState) => void>>();

  constructor(app: App, registry: ScriptRegistry) {
    this.app = app;
    this.registry = registry;
  }

  state(key: string): RunState {
    return this.states.get(key) ?? emptyState();
  }

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  subscribe(key: string, fn: (s: RunState) => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && !set.size) this.listeners.delete(key);
    };
  }

  private emit(key: string): void {
    const s = this.state(key);
    for (const fn of this.listeners.get(key) ?? []) fn(s);
  }

  /** 清掉已结束运行的状态(卡片换脚本时) */
  reset(key: string): void {
    if (this.running.has(key)) return;
    this.states.delete(key);
    this.emit(key);
  }

  run(
    key: string,
    spec: ScriptSpec,
    values: Record<string, ScriptValue>,
    ctx: { boardId: string; elId: string }
  ): void {
    if (this.running.has(key)) return;
    const cp = requireDesktop<ChildProcessModule>("child_process");
    const nodePath = requireDesktop<typeof import("path")>("path");
    const { StringDecoder } =
      requireDesktop<{ StringDecoder: new (enc: string) => StringDecoderLike }>("string_decoder") ?? {};
    const scriptsAbs = this.registry.absDir();
    const vaultAbs = this.registry.vaultAbs();
    const state = emptyState();
    state.status = "running";
    state.startedAt = Date.now();
    this.states.set(key, state);

    const fail = (msg: string) => {
      state.status = "failed";
      state.error = msg;
      state.endedAt = Date.now();
      this.emit(key);
    };
    if (!cp || !nodePath || !StringDecoder || !scriptsAbs || !vaultAbs) {
      fail(t("scriptDesktopOnly"));
      return;
    }

    const scriptAbs = nodePath.join(scriptsAbs, ...spec.path.split("/"));
    const resolved = this.resolveValues(spec, values, vaultAbs, nodePath);
    const args = this.buildArgs(spec, resolved);
    const [cmd, ...pre] = spec.runner.length ? spec.runner : [scriptAbs];
    const argv = spec.runner.length ? [...pre, scriptAbs, ...args] : args;

    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: augmentPath(process.env.PATH ?? "", nodePath),
      PYTHONUNBUFFERED: "1",
      PYTHONIOENCODING: "utf-8",
      GHUB_VAULT: vaultAbs,
      GHUB_DATA_DIR: nodePath.join(vaultAbs, ...ROOT_DIR.split("/")),
      GHUB_SCRIPTS_DIR: scriptsAbs,
      GHUB_SCRIPT: scriptAbs,
      GHUB_BOARD_ID: ctx.boardId,
      GHUB_INPUTS: JSON.stringify(resolved),
    };
    for (const [id, v] of Object.entries(resolved)) {
      env[`GHUB_IN_${id.toUpperCase().replace(/-/g, "_")}`] = Array.isArray(v)
        ? JSON.stringify(v)
        : String(v);
    }

    const runCtx: ScriptRunContext = { key, boardId: ctx.boardId, elId: ctx.elId, runId: ++this.runSeq };
    const cwd = nodePath.dirname(scriptAbs);
    const addLine = (line: RunLine) => {
      state.lines.push(line);
      if (state.lines.length > MAX_LINES) state.lines.splice(0, state.lines.length - MAX_LINES);
    };
    // 结果文件按出现顺序串行导入,保证画布上依次排布
    let outputChain: Promise<void> = Promise.resolve();
    const queueOutput = (payload: string) => {
      const handler = this.onOutput;
      if (!handler) return false;
      outputChain = outputChain.then(async () => {
        let label = payload;
        try {
          const req = parseOutputPayload(payload);
          req.path = nodePath.resolve(cwd, req.path);
          label = nodePath.basename(req.path);
          const name = await handler(runCtx, req);
          state.outputs.imported++;
          addLine({ text: t("scriptOutputImported", { name }), err: false, sys: true });
        } catch (e) {
          state.outputs.failed++;
          addLine({
            text: t("scriptOutputFailed", { name: label, msg: (e as Error).message }),
            err: true,
            sys: true,
          });
        }
        this.emit(key);
      });
      return true;
    };
    const push = (text: string, err: boolean) => {
      const trimmed = text.trim();
      const m = PROGRESS_RE.exec(trimmed);
      if (m && !err) {
        state.progress = Math.max(0, Math.min(100, Number(m[1])));
        state.progressText = m[2] ?? "";
        return;
      }
      const o = OUTPUT_RE.exec(trimmed);
      if (o && !err && queueOutput(o[1])) return;
      addLine({ text, err });
    };
    // 按行切分;\r 覆盖同一行(tqdm 等进度条)
    const makeSink = (err: boolean) => {
      const dec = new StringDecoder("utf8");
      let buf = "";
      let scheduled = false;
      const flushEmit = () => {
        if (scheduled) return;
        scheduled = true;
        window.setTimeout(() => {
          scheduled = false;
          this.emit(key);
        }, 80);
      };
      const pushLine = (raw: string) =>
        push(raw.split("\r").filter((s) => s.length).pop() ?? "", err);
      const consume = (chunk: string, final: boolean) => {
        buf += chunk;
        const parts = buf.split("\n");
        // 最后一段是未换行的残余:运行中留待下次拼接,结束时若非空则输出
        buf = parts.pop() ?? "";
        for (const raw of parts) pushLine(raw);
        if (final && buf) {
          pushLine(buf);
          buf = "";
        }
        flushEmit();
      };
      return {
        data: (b: Buffer) => consume(dec.write(b), false),
        end: () => consume(dec.end(), true),
      };
    };

    let child: ChildLike;
    try {
      child = cp.spawn(cmd, argv, {
        cwd,
        env,
        // POSIX 下自成进程组,停止时连同子进程一起结束
        detached: !Platform.isWin,
        windowsHide: true,
      });
    } catch (e) {
      fail(t("scriptSpawnFailed", { msg: (e as Error).message }));
      return;
    }
    const out = makeSink(false);
    const errSink = makeSink(true);
    child.stdout?.on("data", out.data);
    child.stderr?.on("data", errSink.data);
    const running: Running = { child, stopping: false, killTimer: null };
    this.running.set(key, running);
    this.emit(key);

    let settled = false;
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      this.running.delete(key);
      if (running.killTimer !== null) window.clearTimeout(running.killTimer);
      const notFound = (e as Error & { code?: string }).code === "ENOENT";
      fail(
        notFound
          ? t("scriptRunnerNotFound", { cmd })
          : t("scriptSpawnFailed", { msg: e.message })
      );
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      out.end();
      errSink.end();
      if (running.killTimer !== null) window.clearTimeout(running.killTimer);
      state.endedAt = Date.now();
      state.exitCode = code;
      // 进程已退出,但最后几个结果文件可能还在导入:导入完成后才算结束
      void outputChain.then(() => {
        this.running.delete(key);
        state.stopping = false;
        if (running.stopping) state.status = "stopped";
        else if (code === 0) {
          state.status = "success";
          if (state.progress !== null) state.progress = 100;
        } else {
          state.status = "failed";
          if (code === null && signal) state.error = t("scriptKilledBySignal", { signal });
        }
        this.emit(key);
      });
    });
  }

  /** 停止:先温和终止整个进程组,3 秒后仍未退出则强杀 */
  stop(key: string): void {
    const r = this.running.get(key);
    if (!r || r.stopping) return;
    // 进程已退出、只剩结果导入时不再发信号
    if (this.states.get(key)?.endedAt) return;
    r.stopping = true;
    const s = this.states.get(key);
    if (s) s.stopping = true;
    this.emit(key);
    this.killTree(r.child, "SIGTERM");
    r.killTimer = window.setTimeout(() => this.killTree(r.child, "SIGKILL"), 3000);
  }

  stopAll(): void {
    for (const [key, r] of this.running) {
      r.stopping = true;
      this.killTree(r.child, "SIGKILL");
      this.running.delete(key);
    }
  }

  private killTree(child: ChildLike, signal: "SIGTERM" | "SIGKILL"): void {
    const pid = child.pid;
    if (!pid) return;
    try {
      if (Platform.isWin) {
        const cp = requireDesktop<ChildProcessModule>("child_process");
        cp?.spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          cwd: ".",
          env: process.env,
          detached: false,
          windowsHide: true,
        });
      } else {
        process.kill(-pid, signal);
      }
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* 进程已退出 */
      }
    }
  }

  /** 补齐未填写项的默认值,文件/文件夹的相对路径按仓库根解析为绝对路径 */
  private resolveValues(
    spec: ScriptSpec,
    values: Record<string, ScriptValue>,
    vaultAbs: string,
    nodePath: typeof import("path")
  ): Record<string, ScriptValue> {
    const out: Record<string, ScriptValue> = {};
    const abs = (p: string) => {
      const s = p.trim();
      if (!s) return s;
      return nodePath.isAbsolute(s) ? s : nodePath.join(vaultAbs, s);
    };
    for (const inp of spec.inputs) {
      let v = values[inp.id] ?? initialValue(inp);
      if (inp.type === "number") v = v === "" ? "" : Number(v);
      if (inp.type === "file" || inp.type === "folder") {
        v = Array.isArray(v) ? v.map(abs).filter(Boolean) : abs(String(v));
      }
      out[inp.id] = v;
    }
    return out;
  }

  /**
   * 命令行参数:--id value;多值重复 --id;toggle 为真时只传 --id;空值不传。
   * 与 argparse(action=append / store_true)直接兼容。
   */
  private buildArgs(spec: ScriptSpec, values: Record<string, ScriptValue>): string[] {
    const args: string[] = [];
    for (const inp of spec.inputs) {
      const v = values[inp.id];
      const flag = `--${inp.id}`;
      if (inp.type === "toggle") {
        if (v === true) args.push(flag);
      } else if (Array.isArray(v)) {
        for (const x of v) args.push(flag, x);
      } else if (v !== "" && v !== undefined) {
        args.push(flag, String(v));
      }
    }
    return args;
  }
}

/** GUI 启动的 Obsidian 在 macOS/Linux 上 PATH 很短,补上常见的用户级 bin 目录 */
export function augmentPath(cur: string, nodePath: typeof import("path")): string {
  if (Platform.isWin) return cur;
  const home = process.env.HOME ?? "";
  const extra = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    home && nodePath.join(home, ".local", "bin"),
    home && nodePath.join(home, ".cargo", "bin"),
    "/usr/bin",
    "/bin",
  ].filter(Boolean) as string[];
  // nvm 安装的全局命令(如 claude)在各版本目录下,不在默认 PATH 里
  const fs = requireDesktop<{ readdirSync(p: string): string[] }>("fs");
  if (home && fs) {
    const root = nodePath.join(home, ".nvm", "versions", "node");
    try {
      for (const v of fs.readdirSync(root).sort().reverse()) extra.push(nodePath.join(root, v, "bin"));
    } catch {
      /* 没装 nvm */
    }
  }
  const parts = cur.split(":").filter(Boolean);
  for (const p of extra) if (!parts.includes(p)) parts.push(p);
  return parts.join(":");
}
