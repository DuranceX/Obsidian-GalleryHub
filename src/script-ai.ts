import { arrayBufferToBase64 } from "obsidian";
import { AiCompletion, AiConfig, AiImage, AiPart, complete } from "./ai-client";
import { t } from "./i18n";
import { requireDesktop } from "./scripts";

// 本机命令行模式(claude -p)已归档到 ./archive/script-ai-cli.ts

export interface AiRequest {
  /** 接口配置(含密钥) */
  config: AiConfig;
  /** 写法规范全文,可为空 */
  guide: string;
  /** 这次的修改要求,可为空(按规范润色) */
  instruction: string;
  /** 当前文案 */
  current: string;
  /** 其他输入项的当前值 */
  fields: Array<{ label: string; text: string }>;
  /** 参考图绝对路径,序号对应文案里的「图N」 */
  images: string[];
}

export interface AiHandle {
  promise: Promise<string>;
  cancel(): void;
}

const TIMEOUT_MS = 180000;
/** 参考图长边上限:更大的图服务端也会缩小,先在本地缩小能少传很多数据 */
const MAX_IMAGE_EDGE = 2048;
/** 单张上限:Anthropic 接受 5 MB,留一点余量 */
const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

const OUTPUT_RULE = "只输出修改后的完整文案,不要解释、标题、引号或代码块。";

/**
 * 组装提示词:角色、写法规范和输出要求放 system(同一脚本反复调用时不变);
 * 参考图、其他输入项、当前文案和修改要求放用户消息。图片前各带一个「图N」标签。
 */
export function buildAiPrompt(req: AiRequest, images: AiImage[]): AiCompletion {
  const system = ["你是文案写作助手。根据用户给出的材料修改「当前文案」。"];
  if (req.guide.trim()) system.push("## 写法规范\n" + req.guide.trim());
  system.push("## 输出\n" + OUTPUT_RULE);

  const parts: AiPart[] = [];
  if (images.length) {
    parts.push({ type: "text", text: `## 参考图\n下面是 ${images.length} 张参考图,按顺序对应文案里的「图1」「图2」……` });
    images.forEach((image, i) => {
      parts.push({ type: "text", text: `图${i + 1}:` });
      parts.push({ type: "image", image });
    });
  }
  const sections: string[] = [];
  for (const f of req.fields) {
    if (f.text.trim()) sections.push(`## ${f.label}\n${f.text.trim()}`);
  }
  sections.push("## 当前文案\n" + (req.current.trim() || "(空)"));
  sections.push("## 修改要求\n" + (req.instruction.trim() || "按写法规范润色,保留原意"));
  parts.push({ type: "text", text: sections.join("\n\n") });
  return { system: system.join("\n\n"), parts };
}

/** 读取写法规范文件;路径相对 scripts 目录,不允许跳出该目录 */
export function readGuide(scriptsAbs: string, guide: string | undefined): string {
  if (!guide) return "";
  const fs = requireDesktop<{ readFileSync(p: string, enc: string): string }>("fs");
  const path = requireDesktop<typeof import("path")>("path");
  if (!fs || !path) throw new Error(t("aiDesktopOnly"));
  const root = path.resolve(scriptsAbs);
  const abs = path.resolve(root, guide);
  if (!abs.startsWith(root + path.sep)) throw new Error(t("aiGuideOutside", { path: guide }));
  try {
    return fs.readFileSync(abs, "utf8");
  } catch {
    throw new Error(t("aiGuideMissing", { path: guide }));
  }
}

function stripFence(s: string): string {
  const m = /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(s);
  return m ? m[1] : s;
}

function canvasToBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/jpeg", quality)
  );
}

/** 读取一张参考图;过大时缩到长边 MAX_IMAGE_EDGE 并转成 JPEG */
async function loadImage(abs: string): Promise<AiImage> {
  const fs = requireDesktop<{ existsSync(p: string): boolean; readFileSync(p: string): Uint8Array }>("fs");
  if (!fs) throw new Error(t("aiDesktopOnly"));
  if (!fs.existsSync(abs)) throw new Error(t("aiImageMissing", { path: abs }));
  const ext = abs.slice(abs.lastIndexOf(".") + 1).toLowerCase();
  const mediaType = MIME[ext];
  if (!mediaType) throw new Error(t("aiImageType", { path: abs }));
  const raw = fs.readFileSync(abs);
  const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: mediaType }));
  } catch {
    throw new Error(t("aiImageUnreadable", { path: abs }));
  }
  const edge = Math.max(bitmap.width, bitmap.height);
  if (edge <= MAX_IMAGE_EDGE && bytes.byteLength <= MAX_IMAGE_BYTES) {
    bitmap.close();
    return { mediaType, data: arrayBufferToBase64(bytes) };
  }
  const scale = Math.min(1, MAX_IMAGE_EDGE / edge);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error(t("aiImageUnreadable", { path: abs }));
  // JPEG 没有透明通道,先铺白底
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let blob = await canvasToBlob(canvas, 0.9);
  if (blob.size > MAX_IMAGE_BYTES) blob = await canvasToBlob(canvas, 0.75);
  return { mediaType: "image/jpeg", data: arrayBufferToBase64(await blob.arrayBuffer()) };
}

/** 调用接口生成一次。取消和超时只是丢弃结果,已发出的请求会在服务端跑完 */
export function runAi(req: AiRequest): AiHandle {
  let settle: ((fn: () => void) => void) | null = null;
  let rejectFn: (e: Error) => void = () => {};
  const promise = new Promise<string>((resolve, reject) => {
    rejectFn = reject;
    let done = false;
    const timer = window.setTimeout(() => end(() => reject(new Error(t("aiTimeout")))), TIMEOUT_MS);
    const end = (fn: () => void) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      fn();
    };
    settle = end;
    void (async () => {
      const images: AiImage[] = [];
      for (const p of req.images) images.push(await loadImage(p));
      const text = await complete(req.config, buildAiPrompt(req, images));
      return stripFence(text).trim();
    })().then(
      (text) => end(() => resolve(text)),
      (e: unknown) => end(() => reject(e instanceof Error ? e : new Error(String(e))))
    );
  });
  return {
    promise,
    cancel: () =>
      settle?.(() => rejectFn(Object.assign(new Error("cancelled"), { name: "AbortError" }))),
  };
}
