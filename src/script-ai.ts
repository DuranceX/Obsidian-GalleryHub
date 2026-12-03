import { Platform } from "obsidian";
import { t } from "./i18n";
import { augmentPath, requireDesktop, splitCommand } from "./scripts";

interface AiChild {
  stdin: { end(data: string): void; on(ev: "error", fn: () => void): void } | null;
  stdout: { on(ev: "data", fn: (c: Buffer) => void): void } | null;
  stderr: { on(ev: "data", fn: (c: Buffer) => void): void } | null;
  on(ev: "error", fn: (e: Error) => void): void;
  on(ev: "close", fn: (code: number | null) => void): void;
  kill(signal?: string): boolean;
}

interface CpLike {
  spawn(
    cmd: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string | undefined>; shell: boolean; windowsHide: boolean }
  ): AiChild;
}

interface FsLike {
  existsSync(p: string): boolean;
  mkdtempSync(prefix: string): string;
  copyFileSync(src: string, dest: string): void;
  rmSync(p: string, opts: { recursive: boolean; force: boolean }): void;
}

export interface AiRequest {
  /** 本机命令行;提示词从标准输入传入,结果从标准输出读取 */
  command: string;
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

export function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

export function buildAiPrompt(req: AiRequest, imageNames: string[]): string {
  const sections: string[] = ["你是文案写作助手。根据下面的材料修改「当前文案」。"];
  if (req.guide.trim()) sections.push("## 写法规范\n" + req.guide.trim());
  if (imageNames.length) {
    const list = imageNames.map((n, i) => `- 图${i + 1}: ./${n}`).join("\n");
    sections.push("## 参考图\n请先用读文件的工具查看这些图片,再动笔:\n" + list);
  }
  for (const f of req.fields) {
    if (f.text.trim()) sections.push(`## ${f.label}\n${f.text.trim()}`);
  }
  sections.push("## 当前文案\n" + (req.current.trim() || "(空)"));
  sections.push("## 修改要求\n" + (req.instruction.trim() || "按写法规范润色,保留原意"));
  sections.push("## 输出\n只输出修改后的完整文案,不要解释、标题、引号或代码块。");
  return sections.join("\n\n");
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

function tail(s: string): string {
  return s.trim().split(/\r?\n/).slice(-5).join("\n");
}

/** 在临时目录里运行命令行(参考图复制进去作为工作目录内的文件),结束后清理 */
export function runAi(req: AiRequest): AiHandle {
  let cancel = () => {};
  const promise = new Promise<string>((resolve, reject) => {
    const cp = requireDesktop<CpLike>("child_process");
    const fs = requireDesktop<FsLike>("fs");
    const os = requireDesktop<{ tmpdir(): string }>("os");
    const path = requireDesktop<typeof import("path")>("path");
    if (!cp || !fs || !os || !path) return reject(new Error(t("aiDesktopOnly")));
    const argv = splitCommand(req.command.trim());
    if (!argv.length) return reject(new Error(t("aiNoCommand")));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ghub-ai-"));
    const cleanup = () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 临时目录残留无碍 */
      }
    };
    const names: string[] = [];
    const missing = req.images.find((p) => !fs.existsSync(p));
    if (missing) {
      cleanup();
      return reject(new Error(t("aiImageMissing", { path: missing })));
    }
    try {
      req.images.forEach((p, i) => {
        const name = `image-${i + 1}${path.extname(p) || ".jpg"}`;
        fs.copyFileSync(p, path.join(dir, name));
        names.push(name);
      });
    } catch (e) {
      cleanup();
      return reject(e as Error);
    }

    let child: AiChild;
    try {
      child = cp.spawn(argv[0], argv.slice(1), {
        cwd: dir,
        env: { ...process.env, PATH: augmentPath(process.env.PATH ?? "", path) },
        shell: Platform.isWin,
        windowsHide: true,
      });
    } catch (e) {
      cleanup();
      return reject(e as Error);
    }

    const outBufs: Buffer[] = [];
    const errBufs: Buffer[] = [];
    let done = false;
    let timer = 0;
    const end = (fn: () => void) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      cleanup();
      fn();
    };
    child.stdout?.on("data", (c) => outBufs.push(c));
    child.stderr?.on("data", (c) => errBufs.push(c));
    child.on("error", (e) =>
      end(() => {
        const notFound = (e as Error & { code?: string }).code === "ENOENT";
        reject(new Error(notFound ? t("aiCommandNotFound", { cmd: argv[0] }) : e.message));
      })
    );
    child.on("close", (code) =>
      end(() => {
        const text = stripFence(Buffer.concat(outBufs).toString("utf8")).trim();
        if (code === 0 && text) return resolve(text);
        if (code === 0) return reject(new Error(t("aiEmpty")));
        const msg = tail(Buffer.concat(errBufs).toString("utf8"));
        reject(new Error(t("aiFailed", { code: code ?? "?", msg })));
      })
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(buildAiPrompt(req, names));

    timer = window.setTimeout(() => {
      child.kill("SIGTERM");
      end(() => reject(new Error(t("aiTimeout"))));
    }, TIMEOUT_MS);
    cancel = () => {
      child.kill("SIGTERM");
      end(() => reject(Object.assign(new Error("cancelled"), { name: "AbortError" })));
    };
  });
  return { promise, cancel: () => cancel() };
}
