import { setIcon } from "obsidian";
import { t } from "./i18n";
import { AiHandle, AiRequest, isAbort, runAi } from "./script-ai";
import { innerScrollWantsWheel } from "./wheel";

export interface AiPanelOptions {
  /** 被辅助的输入项名称,显示在面板标题下 */
  title: string;
  /** 面板贴在这个元素(被辅助的输入框)的右侧 */
  anchor: HTMLElement;
  /** 打开时输入框里的文案 */
  current: string;
  /** 附带的参考图数量(仅用于提示) */
  imageCount: number;
  /** 按修改要求和当前文案组装请求;规范文件读取失败时可抛错 */
  buildRequest: (instruction: string, current: string) => AiRequest;
  onApply: (text: string, mode: "replace" | "append") => void;
  onClose: () => void;
}

const QUICK: Array<{ label: () => string; instruction: string }> = [
  { label: () => t("aiQuickPolish"), instruction: "" },
  {
    label: () => t("aiQuickDetail"),
    instruction: "补充画面、动作、表情和光线的细节,保持原意和原有结构",
  },
  {
    label: () => t("aiQuickSlow"),
    instruction: "把动作放慢:拆成更细的连续小动作,每个动作留出更长的时间",
  },
  {
    label: () => t("aiQuickShots"),
    instruction: "按歌词时间戳把文案拆成逐句镜头,每个镜头写清谁在做什么;歌词行原样保留",
  },
];

/** 贴在输入框右侧的 AI 辅助面板:跟随画布平移缩放,不使用全局弹窗;自带运行状态显示 */
export class AiAssistPanel {
  private root: HTMLElement | null = null;
  private timer = 0;
  private startedAt = 0;
  private stateEl!: HTMLElement;
  private handle: AiHandle | null = null;
  private instructionEl!: HTMLTextAreaElement;
  private genBtn!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private resultBox!: HTMLElement;
  private resultEl!: HTMLTextAreaElement;

  constructor(private host: HTMLElement, private opts: AiPanelOptions) {}

  open(): void {
    const root = this.host.createDiv({ cls: "ghub-ai-panel" });
    this.root = root;
    this.host.addClass("has-ai-panel");

    // 面板内的交互不触发画布拖拽/平移/快捷键
    const stop = (e: Event) => e.stopPropagation();
    for (const ev of ["pointerdown", "dblclick", "keyup"]) root.addEventListener(ev, stop);
    root.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") this.close();
    });
    // 只有面板里的多行输入等组件在该方向上还能滚动时才抢滚轮,其余交给画布
    root.addEventListener(
      "wheel",
      (e) => {
        if (innerScrollWantsWheel(e, root)) e.stopPropagation();
      },
      { passive: true }
    );

    const head = root.createDiv({ cls: "ghub-ai-head" });
    setIcon(head.createDiv({ cls: "ghub-ai-icon" }), "sparkles");
    const titles = head.createDiv({ cls: "ghub-ai-titles" });
    titles.createDiv({ cls: "ghub-ai-name", text: t("aiAssist") });
    titles.createDiv({ cls: "ghub-ai-sub", text: this.opts.title });
    this.stateEl = head.createDiv({ cls: "ghub-ai-state" });
    const closeBtn = head.createEl("button", {
      cls: "ghub-ai-close",
      attr: { type: "button", "aria-label": t("aiClose") },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.close());

    root.createDiv({ cls: "ghub-ai-progress" }).createDiv({ cls: "ghub-ai-progress-fill" });

    const body = root.createDiv({ cls: "ghub-ai-body" });
    if (this.opts.imageCount) {
      body.createDiv({ cls: "ghub-ai-meta", text: t("aiImagesN", { n: this.opts.imageCount }) });
    }

    const quick = body.createDiv({ cls: "ghub-ai-quick" });
    for (const q of QUICK) {
      const b = quick.createEl("button", { cls: "ghub-ai-chip", text: q.label(), attr: { type: "button" } });
      b.addEventListener("click", () => {
        this.instructionEl.value = q.instruction;
        this.generate();
      });
    }

    this.instructionEl = body.createEl("textarea", {
      cls: "ghub-ai-instruction",
      attr: { rows: "2", placeholder: t("aiInstructionPlaceholder") },
    });
    this.instructionEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
        e.preventDefault();
        this.generate();
      }
    });

    const bar = body.createDiv({ cls: "ghub-ai-actions" });
    this.statusEl = bar.createDiv({ cls: "ghub-ai-status" });
    this.genBtn = bar.createEl("button", {
      cls: "ghub-ai-btn is-primary",
      text: t("aiGenerate"),
      attr: { type: "button" },
    });
    this.genBtn.addEventListener("click", () => {
      if (this.handle) this.cancelRun();
      else this.generate();
    });

    this.resultBox = body.createDiv({ cls: "ghub-ai-result is-hidden" });
    this.resultBox.createDiv({ cls: "ghub-ai-label", text: t("aiResult") });
    this.resultEl = this.resultBox.createEl("textarea", { cls: "ghub-ai-text", attr: { rows: "9" } });
    const orig = this.resultBox.createEl("details", { cls: "ghub-ai-orig" });
    orig.createEl("summary", { text: t("aiOriginal") });
    const origText = orig.createEl("textarea", {
      cls: "ghub-ai-text is-readonly",
      attr: { rows: "6", readonly: "true" },
    });
    origText.value = this.opts.current;

    const acts = this.resultBox.createDiv({ cls: "ghub-ai-actions" });
    const retry = acts.createEl("button", { cls: "ghub-ai-btn", text: t("aiRetry"), attr: { type: "button" } });
    retry.addEventListener("click", () => this.generate());
    const append = acts.createEl("button", { cls: "ghub-ai-btn", text: t("aiAppend"), attr: { type: "button" } });
    append.addEventListener("click", () => this.apply("append"));
    const replace = acts.createEl("button", {
      cls: "ghub-ai-btn is-primary",
      text: t("aiApply"),
      attr: { type: "button" },
    });
    replace.addEventListener("click", () => this.apply("replace"));

    this.setState("idle");
    this.place();

    window.requestAnimationFrame(() => this.instructionEl.focus({ preventScroll: true }));
  }

  close(): void {
    const root = this.root;
    if (!root) return;
    this.root = null;
    window.clearInterval(this.timer);
    const h = this.handle;
    this.handle = null;
    h?.cancel();
    root.remove();
    this.host.removeClass("has-ai-panel");
    this.opts.onClose();
  }

  /** 面板挂在脚本卡片节点里:打开时定位在被辅助输入框的右侧、与输入框顶部对齐,之后随卡片一起在画布里移动和缩放 */
  private place(): void {
    const root = this.root;
    if (!root) return;
    const hr = this.host.getBoundingClientRect();
    const ar = this.opts.anchor.getBoundingClientRect();
    // 画布缩放后屏幕尺寸与布局尺寸的比例
    const scale = this.host.offsetWidth ? hr.width / this.host.offsetWidth : 1;
    root.style.left = `${(ar.right - hr.left) / scale + 12}px`;
    root.style.top = `${(ar.top - hr.top) / scale}px`;
  }

  private apply(mode: "replace" | "append"): void {
    const text = this.resultEl.value.trim();
    if (!text) return;
    this.opts.onApply(text, mode);
    this.close();
  }

  private setBusy(busy: boolean): void {
    this.genBtn.setText(busy ? t("aiCancel") : t("aiGenerate"));
    this.statusEl.removeClass("is-error");
    this.statusEl.setText("");
    this.setState(busy ? "running" : "idle");
  }

  /** 状态徽标、运行中的边框光带和进度条;运行中徽标显示已用秒数 */
  private setState(state: "idle" | "running" | "done" | "failed"): void {
    const root = this.root;
    if (!root) return;
    window.clearInterval(this.timer);
    root.toggleClass("is-running", state === "running");
    root.toggleClass("is-done", state === "done");
    root.toggleClass("is-failed", state === "failed");
    this.stateEl.className = `ghub-ai-state is-${state}`;
    const label = {
      idle: t("aiStateIdle"),
      running: t("aiStateRunning"),
      done: t("aiStateDone"),
      failed: t("aiStateFailed"),
    }[state];
    if (state !== "running") {
      this.stateEl.setText(label);
      return;
    }
    this.startedAt = Date.now();
    const show = (): void =>
      this.stateEl.setText(`${label} ${Math.floor((Date.now() - this.startedAt) / 1000)}s`);
    show();
    this.timer = window.setInterval(show, 1000);
  }

  private fail(e: unknown): void {
    this.statusEl.addClass("is-error");
    this.statusEl.setText((e as Error).message);
    this.setState("failed");
  }

  private cancelRun(): void {
    const h = this.handle;
    this.handle = null;
    h?.cancel();
    this.setBusy(false);
  }

  private generate(): void {
    const prev = this.handle;
    this.handle = null;
    prev?.cancel();
    let handle: AiHandle;
    try {
      handle = runAi(this.opts.buildRequest(this.instructionEl.value.trim(), this.opts.current));
    } catch (e) {
      this.setBusy(false);
      this.fail(e);
      return;
    }
    this.handle = handle;
    this.setBusy(true);
    handle.promise
      .then((text) => {
        if (this.handle !== handle) return;
        this.handle = null;
        this.setBusy(false);
        this.setState("done");
        this.resultEl.value = text;
        this.resultBox.removeClass("is-hidden");
        this.place();
      })
      .catch((e: unknown) => {
        if (this.handle !== handle) return;
        this.handle = null;
        this.setBusy(false);
        if (!isAbort(e)) this.fail(e);
      });
  }
}
