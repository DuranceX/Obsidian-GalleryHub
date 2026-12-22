import { App, Menu, Notice, Platform, setIcon } from "obsidian";
import { GalleryStore } from "./store";
import { GalleryItem, LayoutPos, BoardElement, ELEMENT_COLORS } from "./types";
import { t } from "./i18n";
import { DetailModal } from "./detail";
import { Importer } from "./importer";
import { ThumbCache } from "./thumbs";
import { targetIcon, openItem, canOpen, revealOrigin, canRevealOrigin } from "./resource";
import {
  ScriptServices,
  chooseScript,
  copyRunLog,
  mountScriptCard,
  runKey,
} from "./script-card";

const MIN_SCALE = 0.05;
const MAX_SCALE = 8;
const DEFAULT_CARD_W = 320;
/** 视频卡片底部原生控制条的高度(画布坐标),该区域内的点击交给播放器 */
const VIDEO_CONTROLS_H = 44;
const DEFAULT_SCRIPT_W = 360;
/** 对齐吸附阈值(屏幕像素,按缩放换算到世界坐标) */
const SNAP_THRESHOLD = 6;
/** 缩放灵敏度:鼠标滚轮每刻度 deltaY≈100;触摸板捏合 deltaY 只有个位数,需要更大的系数 */
const WHEEL_ZOOM_SPEED = 0.0015;
const PINCH_ZOOM_SPEED = 0.01;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 拖拽时是否按住 Mod 键(Mac 为 Cmd,其他平台为 Ctrl) */
function isSnapMod(e: MouseEvent | KeyboardEvent): boolean {
  return Platform.isMacOS ? e.metaKey : e.ctrlKey;
}

/** 系统剪贴板中脚本卡片数据的类型标记 */
const SCRIPT_CLIP_TYPE = "galleryhub/script-cards";

/** 剪贴板里的一张脚本卡片(不含 id,粘贴时重新生成) */
type ScriptClipCard = Pick<BoardElement, "x" | "y" | "w" | "h" | "script" | "values" | "color">;

/** 最近被指针操作过的画布;多个视图同时打开时只让它响应粘贴 */
let activeCanvas: CanvasBoard | null = null;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** 解析剪贴板文本;不是 GalleryHub 写入的脚本卡片数据时返回 null */
function parseScriptClip(text: string): ScriptClipCard[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(data) || data.type !== SCRIPT_CLIP_TYPE || !Array.isArray(data.cards))
    return null;
  const cards: ScriptClipCard[] = [];
  for (const c of data.cards as unknown[]) {
    if (!isRecord(c) || typeof c.script !== "string" || !c.script) continue;
    if (![c.x, c.y, c.w, c.h].every(isFiniteNum)) continue;
    const values: NonNullable<BoardElement["values"]> = {};
    if (isRecord(c.values)) {
      for (const [k, v] of Object.entries(c.values)) {
        if (
          typeof v === "string" ||
          typeof v === "boolean" ||
          isFiniteNum(v) ||
          (Array.isArray(v) && v.every((s) => typeof s === "string"))
        )
          values[k] = v as string | number | boolean | string[];
      }
    }
    cards.push({
      x: c.x as number,
      y: c.y as number,
      w: Math.max(80, c.w as number),
      h: Math.max(0, c.h as number),
      script: c.script,
      values,
      color: typeof c.color === "string" && c.color ? c.color : undefined,
    });
  }
  return cards.length ? cards : null;
}

/**
 * 无限画布:单个 transform 容器承载所有卡片。
 * - 空格/中键/空白处左键拖拽平移;滚轮缩放(以指针为中心)
 * - 卡片拖拽移动、右下角手柄缩放,写回 layouts[boardId]
 * - 双击卡片开详情;右键卡片菜单(置顶/置底/从画布移除)
 */
export class CanvasBoard {
  private app: App;
  private store: GalleryStore;
  private boardId: string;
  private getTheme: () => string;
  private importer: Importer;
  private onDeleteFiles: (items: GalleryItem[]) => void;
  private thumbs: ThumbCache | null;
  private scripts: ScriptServices | null;
  /** 脚本卡片的订阅清理(每次重渲染前执行) */
  private scriptCleanups: Array<() => void> = [];

  private hostEl: HTMLElement;
  private worldEl!: HTMLElement;
  /** 视口变换 */
  private tx = 0;
  private ty = 0;
  private scale = 1;
  /** 卡片 DOM 索引 */
  private cardEls = new Map<string, HTMLElement>();
  /** 画布元素(文字/画框)DOM 索引 */
  private elEls = new Map<string, HTMLElement>();
  /** 框选中的卡片 id */
  private selectedIds = new Set<string>();
  /** 框选中的画布元素 id */
  private selectedElIds = new Set<string>();
  private detachFns: Array<() => void> = [];
  /** 当前拖拽中不参与移动的对象矩形(吸附目标) */
  private snapTargets: Rect[] = [];
  /** 当前拖拽对象组的初始外接矩形 */
  private snapOrigin: Rect | null = null;
  /** 对齐线 DOM */
  private guideEls: HTMLElement[] = [];
  /** 拖拽中按下/松开 Mod 键时,用最新指针位置重算一次 */
  private dragRefresh: ((snap: boolean) => void) | null = null;
  /** 指针在画布内时的世界坐标(粘贴落点),离开画布时为 null */
  private pointerWorld: { x: number; y: number } | null = null;

  constructor(
    app: App,
    store: GalleryStore,
    boardId: string,
    hostEl: HTMLElement,
    getTheme: () => string,
    importer: Importer,
    onDeleteFiles: (items: GalleryItem[]) => void,
    thumbs?: ThumbCache,
    scripts?: ScriptServices
  ) {
    this.app = app;
    this.store = store;
    this.boardId = boardId;
    this.hostEl = hostEl;
    this.getTheme = getTheme;
    this.importer = importer;
    this.onDeleteFiles = onDeleteFiles;
    this.thumbs = thumbs ?? null;
    this.scripts = scripts ?? null;
    this.build();
  }

  destroy(): void {
    this.disposeScriptCards();
    if (activeCanvas === this) activeCanvas = null;
    for (const fn of this.detachFns) fn();
    this.detachFns = [];
    this.hostEl.empty();
  }

  // ================= 构建 =================

  private build(): void {
    const host = this.hostEl;
    host.empty();
    host.addClass("ghub-canvas");
    this.worldEl = host.createDiv({ cls: "ghub-world" });

    this.renderAll();
    this.fitAll(false);
    this.buildToolbar();
    // 脚本文件被修改/重命名后,刷新卡片上的表单
    if (this.scripts) {
      this.detachFns.push(this.scripts.registry.onChange(() => this.renderAll()));
    }

    // ---- 系统文件拖入:直接落画布(同时入库) ----
    host.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    host.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const files = e.dataTransfer?.files;
      if (!files?.length) return;
      const rect = host.getBoundingClientRect();
      const wx = (e.clientX - rect.left - this.tx) / this.scale;
      const wy = (e.clientY - rect.top - this.ty) / this.scale;
      void this.importer.importFiles(files).then((n) => {
        if (!n) return;
        // 最新导入的 n 个条目落到放置点
        const all = [...this.store.getItems()].sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt)
        );
        const maxZ = Math.max(
          0,
          ...this.store
            .itemsOnBoard(this.boardId)
            .map((x) => x.layouts[this.boardId]?.z ?? 0)
        );
        all.slice(0, n).forEach((it, i) => {
          this.store.setLayout(
            it.id,
            this.boardId,
            {
              x: wx + i * 36,
              y: wy + i * 36,
              w: DEFAULT_CARD_W,
              h: null,
              z: maxZ + 1 + i,
            },
            i < n - 1
          );
        });
      });
    });

    // ---- 平移:中键 / 空格+左键;左键空白改为框选 ----
    let panning = false;
    let spaceHeld = false;
    let lastX = 0;
    let lastY = 0;

    const keydown = (e: KeyboardEvent) => {
      if (this.dragRefresh && (e.key === "Meta" || e.key === "Control"))
        this.dragRefresh(isSnapMod(e));
      if (this.isEditableTarget(e)) return;
      if (e.code === "Space") {
        spaceHeld = true;
        host.addClass("is-pan-ready");
        e.preventDefault();
      }
      if (e.key === "Escape") this.clearSelection();
      if (isSnapMod(e) && !e.shiftKey && !e.altKey) {
        const k = e.key.toLowerCase();
        // 页面上有选中的文字(如脚本输出)时交给浏览器复制文字
        const sel = window.getSelection();
        const hasTextSel = !!sel && !sel.isCollapsed && sel.toString().length > 0;
        // 只响应指针所在(或焦点所在)的画布,避免在其他面板里误粘贴
        const here =
          activeCanvas === this &&
          (!!this.pointerWorld || this.hostEl.contains(document.activeElement));
        if (k === "c" && here && !hasTextSel && this.selectedScriptCards().length) {
          e.preventDefault();
          this.copyScriptCards(this.selectedScriptCards());
        }
        if (k === "v" && here) {
          e.preventDefault();
          void this.pasteScriptCards(this.pointerWorld ?? this.centerWorld());
        }
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (this.selectionSize()) {
          e.preventDefault();
          this.deleteSelection();
        }
      }
    };
    const keyup = (e: KeyboardEvent) => {
      if (this.dragRefresh && (e.key === "Meta" || e.key === "Control"))
        this.dragRefresh(isSnapMod(e));
      if (e.code === "Space") {
        spaceHeld = false;
        host.removeClass("is-pan-ready");
      }
    };
    window.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    this.detachFns.push(() => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
    });

    // 框选状态
    let marquee: HTMLElement | null = null;
    let mx0 = 0;
    let my0 = 0;
    let marqueeMoved = false;

    host.addEventListener("pointerdown", (e) => {
      const onNode = (e.target as HTMLElement).closest(
        ".ghub-cnode, .ghub-cel, .ghub-cbar"
      );
      // 空白画布上的任意点击都结束文字编辑。后续框选会 preventDefault，
      // 因此不能只依赖浏览器自动转移焦点来触发 blur。
      if (!onNode) this.finishEditing();
      // 平移:中键任意处 / 空格+左键
      if (e.button === 1 || (e.button === 0 && spaceHeld)) {
        panning = true;
        lastX = e.clientX;
        lastY = e.clientY;
        host.addClass("is-panning");
        host.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }
      // 框选:左键按在空白处
      if (e.button === 0 && !onNode) {
        const rect = host.getBoundingClientRect();
        mx0 = e.clientX - rect.left;
        my0 = e.clientY - rect.top;
        marqueeMoved = false;
        marquee = host.createDiv({ cls: "ghub-marquee" });
        marquee.style.left = `${mx0}px`;
        marquee.style.top = `${my0}px`;
        host.setPointerCapture(e.pointerId);
        e.preventDefault();
      }
    });
    // 记录指针所在画布和位置,供粘贴脚本卡片使用
    const trackPointer = (e: PointerEvent) => {
      activeCanvas = this;
      const rect = host.getBoundingClientRect();
      this.pointerWorld = {
        x: (e.clientX - rect.left - this.tx) / this.scale,
        y: (e.clientY - rect.top - this.ty) / this.scale,
      };
    };
    host.addEventListener("pointerenter", trackPointer);
    host.addEventListener("pointerdown", trackPointer, true);
    host.addEventListener("pointermove", trackPointer, true);
    host.addEventListener("pointerleave", () => {
      this.pointerWorld = null;
    });
    host.addEventListener("pointermove", (e) => {
      if (panning) {
        this.tx += e.clientX - lastX;
        this.ty += e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        this.applyTransform();
        return;
      }
      if (marquee) {
        const rect = host.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        if (Math.abs(mx - mx0) + Math.abs(my - my0) > 4) marqueeMoved = true;
        const x = Math.min(mx0, mx);
        const y = Math.min(my0, my);
        const w = Math.abs(mx - mx0);
        const h = Math.abs(my - my0);
        marquee.style.left = `${x}px`;
        marquee.style.top = `${y}px`;
        marquee.style.width = `${w}px`;
        marquee.style.height = `${h}px`;
        this.updateMarqueeSelection(x, y, w, h, e.ctrlKey || e.metaKey || e.shiftKey);
      }
    });
    const endPointer = (e: PointerEvent) => {
      if (panning) {
        panning = false;
        host.removeClass("is-panning");
      }
      if (marquee) {
        marquee.remove();
        marquee = null;
        // 原地单击空白(没拖出框)= 清除选择
        if (!marqueeMoved) this.clearSelection();
      }
      try {
        host.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };
    host.addEventListener("pointerup", endPointer);
    host.addEventListener("pointercancel", endPointer);

    // ---- 滚轮 / 触摸板 ----
    // 三种意图:鼠标滚轮→缩放(行为不变);触摸板捏合→缩放;触摸板双指移动→平移。
    //
    // 设备识别(参考 Figma/tldraw 等做法):鼠标滚轮每个物理刻度的 wheelDeltaY 恒为
    // 120 的整数倍(WHEEL_DELTA 标准),触摸板则是任意细碎值。故 wheelDeltaY 非 120
    // 倍数即判为触摸板。
    //
    // 抖动来自"逐事件判定":垂直滚动时 deltaX 会间歇为 0、deltaY 会间歇为整数,
    // 同一次连续手势会在平移/缩放间反复横跳。
    // 但捏合缩放带 ctrlKey=true、平移带 ctrlKey=false,ctrlKey 是每事件可靠的即时信号,
    // 故捏合无需锁存;锁存只用于无法即时区分的 non-ctrl 场景(触摸板平移 vs 鼠标滚轮缩放)。
    // 这样"捏合缩放后立刻平移"能凭 ctrlKey 立即切换,不会残留缩放模式。
    let panLatch: boolean | null = null; // null=未判定;true=平移;false=缩放
    let wheelIdleTimer: number | null = null;
    // 会话级设备记忆:一旦出现任一触摸板特征事件即认定为触摸板,此后 non-ctrl 一律平移。
    // 免疫单次事件数值巧合(如快速平移时 wheelDeltaY 恰为 120 倍数、或纯水平移动时 deltaY=0)。
    let trackpadSeen = false;
    const WHEEL_GESTURE_IDLE = 120; // ms:超过此静默期视为新手势,允许重新判定
    this.detachFns.push(() => {
      if (wheelIdleTimer !== null) window.clearTimeout(wheelIdleTimer);
    });

    host.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();

        let doPan: boolean;
        if (e.ctrlKey || e.metaKey) {
          // 捏合手势 / Ctrl+滚轮:即时缩放,并清除平移锁存,
          // 使紧接其后的平移手势能立即重新判定
          doPan = false;
          panLatch = null;
          if (wheelIdleTimer !== null) {
            window.clearTimeout(wheelIdleTimer);
            wheelIdleTimer = null;
          }
        } else {
          // non-ctrl:手势起始判定一次并锁存,手势中途不改判
          if (panLatch === null) {
            // 触摸板特征(实测数据验证):
            // 1. deltaX ≠ 0 —— 鼠标滚轮不产生横向分量,这是最强证据;
            //    且纯水平双指移动时 deltaY=0、wheelDeltaY=0,只能靠 deltaX 识别
            // 2. wheelDeltaY 存在且非 120 倍数 —— 鼠标每刻度恒为 120 的整数倍
            const wdy = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
            const looksTrackpad =
              e.deltaMode === 0 &&
              (e.deltaX !== 0 ||
                (wdy !== undefined && wdy !== 0 && Math.abs(wdy) % 120 !== 0));
            if (looksTrackpad) trackpadSeen = true;
            // 会话内已确认过触摸板 → 此后 non-ctrl 一律平移,免疫数值巧合
            panLatch = trackpadSeen || looksTrackpad;
          }
          doPan = panLatch;
          // 静默一段时间后结束当前手势,下次重新判定
          if (wheelIdleTimer !== null) window.clearTimeout(wheelIdleTimer);
          wheelIdleTimer = window.setTimeout(() => {
            panLatch = null;
            wheelIdleTimer = null;
          }, WHEEL_GESTURE_IDLE);
        }

        if (doPan) {
          this.tx -= e.deltaX;
          this.ty -= e.deltaY;
        } else {
          // 以指针为中心缩放
          const rect = host.getBoundingClientRect();
          const px = e.clientX - rect.left;
          const py = e.clientY - rect.top;
          // 区分触摸板捏合与鼠标 Ctrl+滚轮,只影响缩放速度(见 docs/05 问题五)。
          // 不能用 wheelDeltaY 的 120 倍数判断:实测 macOS 捏合时 wheelDeltaY 恒为 ±120。
          // 改看 deltaY:捏合是 0.2~3 左右的细碎小数,鼠标每刻度通常是 ±100 左右的整数。
          const isPinch =
            e.ctrlKey &&
            e.deltaMode === 0 &&
            (!Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 50);
          const speed = isPinch ? PINCH_ZOOM_SPEED : WHEEL_ZOOM_SPEED;
          const factor = Math.exp(-e.deltaY * speed);
          const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.scale * factor));
          const k = next / this.scale;
          // 指针下的世界点保持不动
          this.tx = px - (px - this.tx) * k;
          this.ty = py - (py - this.ty) * k;
          this.scale = next;
        }
        this.applyTransform();
      },
      { passive: false }
    );

    // ---- 空白右键:添加元素 / 视图 ----
    host.addEventListener("contextmenu", (e) => {
      if ((e.target as HTMLElement).closest(".ghub-cnode, .ghub-cel")) return;
      e.preventDefault();
      const rect = host.getBoundingClientRect();
      const wx = (e.clientX - rect.left - this.tx) / this.scale;
      const wy = (e.clientY - rect.top - this.ty) / this.scale;
      const menu = new Menu();
      menu.addItem((mi) =>
        mi.setTitle(t("addText")).setIcon("type").onClick(() => this.addText(wx, wy))
      );
      menu.addItem((mi) =>
        mi.setTitle(t("addFrame")).setIcon("square").onClick(() => this.addFrame(wx, wy))
      );
      if (this.scripts) {
        menu.addItem((mi) =>
          mi
            .setTitle(t("addScript"))
            .setIcon("terminal")
            .onClick(() => this.addScript(wx, wy))
        );
        menu.addItem((mi) =>
          mi
            .setTitle(t("pasteScriptCards"))
            .setIcon("clipboard-paste")
            .onClick(() => void this.pasteScriptCards({ x: wx, y: wy }))
        );
      }
      menu.addSeparator();
      menu.addItem((mi) =>
        mi.setTitle(t("fitAll")).setIcon("maximize").onClick(() => this.fitAll())
      );
      menu.addItem((mi) =>
        mi.setTitle(t("resetZoom")).setIcon("search").onClick(() => {
          this.scale = 1;
          this.applyTransform();
        })
      );
      menu.showAtMouseEvent(e);
    });
  }

  // ================= 悬浮工具栏 =================

  private buildToolbar(): void {
    const bar = this.hostEl.createDiv({ cls: "ghub-cbar" });
    const tool = (icon: string, label: string, onClick: () => void) => {
      const btn = bar.createEl("button", {
        cls: "ghub-cbar-btn",
        attr: { "aria-label": label, title: label },
      });
      setIcon(btn, icon);
      btn.addEventListener("click", onClick);
      return btn;
    };
    tool("type", t("addTextCenter"), () => {
      const c = this.centerWorld();
      this.addText(c.x, c.y);
    });
    tool("square", t("addFrameCenter"), () => {
      const c = this.centerWorld();
      this.addFrame(c.x - 240, c.y - 160);
    });
    if (this.scripts) {
      tool("terminal", t("addScriptCenter"), () => {
        const c = this.centerWorld();
        this.addScript(c.x - DEFAULT_SCRIPT_W / 2, c.y - 120);
      });
    }
    bar.createDiv({ cls: "ghub-cbar-sep" });
    tool("maximize", t("fitAll"), () => this.fitAll());
    tool("search", t("resetZoom"), () => {
      this.scale = 1;
      this.applyTransform();
    });
  }

  private addText(x: number, y: number): void {
    const id = this.store.addBoardElement(this.boardId, {
      kind: "text",
      x,
      y,
      w: 260,
      h: 0,
      text: "",
    });
    if (id) window.setTimeout(() => this.focusElementEditor(id), 50);
  }

  private addFrame(x: number, y: number): void {
    this.store.addBoardElement(this.boardId, {
      kind: "frame",
      x,
      y,
      w: 480,
      h: 320,
      text: t("frameDefaultLabel"),
    });
  }

  private addScript(x: number, y: number): void {
    if (!this.scripts) return;
    void chooseScript(this.app, this.scripts.registry, (path) => {
      this.store.addBoardElement(this.boardId, {
        kind: "script",
        x,
        y,
        w: DEFAULT_SCRIPT_W,
        h: 0,
        text: "",
        script: path,
        values: {},
      });
    });
  }

  /** 让脚本卡片换一个脚本(运行中不允许),旧输入值清空 */
  private changeScript(el: BoardElement): void {
    if (!this.scripts) return;
    const key = runKey(this.boardId, el.id);
    if (this.scripts.runner.isRunning(key)) {
      new Notice(t("scriptStillRunning"));
      return;
    }
    void chooseScript(this.app, this.scripts.registry, (path) => {
      this.scripts?.runner.reset(key);
      this.store.updateBoardElement(this.boardId, el.id, { script: path, values: {} });
    });
  }

  /** 删除脚本卡片前停止其运行中的进程 */
  private stopScriptOf(elId: string): void {
    this.scripts?.runner.stop(runKey(this.boardId, elId));
  }

  /** 当前选中集里的脚本卡片 */
  private selectedScriptCards(): BoardElement[] {
    return this.store
      .boardElements(this.boardId)
      .filter((x) => x.kind === "script" && this.selectedElIds.has(x.id));
  }

  /** 把脚本卡片(脚本、输入值、尺寸、颜色)写入系统剪贴板;运行输出不复制 */
  private copyScriptCards(els: BoardElement[]): void {
    const cards: ScriptClipCard[] = els
      .filter((x) => x.kind === "script" && x.script)
      .map((x) => ({
        x: x.x,
        y: x.y,
        w: x.w,
        h: x.h,
        script: x.script,
        values: x.values ?? {},
        color: x.color,
      }));
    if (!cards.length) return;
    const text = JSON.stringify({ type: SCRIPT_CLIP_TYPE, version: 1, cards });
    navigator.clipboard.writeText(text).then(
      () => new Notice(t("scriptCardsCopied", { n: cards.length })),
      () => new Notice(t("clipboardWriteFailed"))
    );
  }

  /** 从系统剪贴板粘贴脚本卡片:整组左上角落在 at,并选中新卡片 */
  private async pasteScriptCards(at: { x: number; y: number }): Promise<void> {
    if (!this.scripts) return;
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      /* 读取失败按空剪贴板处理 */
    }
    const cards = parseScriptClip(text);
    if (!cards) {
      new Notice(t("noScriptCardsInClipboard"));
      return;
    }
    const x0 = Math.min(...cards.map((c) => c.x));
    const y0 = Math.min(...cards.map((c) => c.y));
    const ids: string[] = [];
    for (const c of cards) {
      const id = this.store.addBoardElement(this.boardId, {
        kind: "script",
        x: at.x + c.x - x0,
        y: at.y + c.y - y0,
        w: c.w,
        h: c.h,
        text: "",
        script: c.script,
        values: c.values,
        color: c.color,
      });
      if (id) ids.push(id);
    }
    if (!ids.length) return;
    this.clearSelection();
    for (const id of ids) {
      this.selectedElIds.add(id);
      this.elEls.get(id)?.addClass("is-selected");
    }
  }

  private disposeScriptCards(): void {
    for (const fn of this.scriptCleanups) fn();
    this.scriptCleanups = [];
  }

  private focusElementEditor(elId: string): void {
    const node = this.worldEl.querySelector<HTMLElement>(
      `.ghub-cel[data-id="${elId}"]`
    );
    // 触发元素自身的双击编辑逻辑
    node?.dispatchEvent(new MouseEvent("dblclick", { bubbles: false }));
  }

  /** 应用元素颜色(CSS 变量供样式取用) */
  private applyElementColor(node: HTMLElement, el: BoardElement): void {
    if (el.color) node.style.setProperty("--cel-color", el.color);
    else node.style.removeProperty("--cel-color");
  }

  private isEditableTarget(e: Event): boolean {
    const t = e.target as HTMLElement | null;
    return (
      !!t &&
      (t.instanceOf(HTMLInputElement) ||
        t.instanceOf(HTMLTextAreaElement) ||
        t.instanceOf(HTMLSelectElement) ||
        t.isContentEditable)
    );
  }

  /** 结束画布中当前的内联文字编辑并触发其 blur 保存逻辑。 */
  private finishEditing(): void {
    const editors = this.hostEl.querySelectorAll<HTMLElement>(
      '.ghub-cel.is-editing [contenteditable="true"]'
    );
    editors.forEach((editor) => editor.blur());
  }

  // ================= 对齐吸附 =================

  /** DOM 节点在世界坐标中的矩形 */
  private domRect(dom: HTMLElement): Rect {
    return {
      x: dom.offsetLeft,
      y: dom.offsetTop,
      w: dom.offsetWidth,
      h: dom.offsetHeight,
    };
  }

  /** 拖拽开始:记录移动组外接矩形和其余对象(吸附目标) */
  private beginSnap(cardIds: Iterable<string>, elIds: Iterable<string>): void {
    const movingCards = new Set(cardIds);
    const movingEls = new Set(elIds);
    const moving: Rect[] = [];
    this.snapTargets = [];
    for (const [id, dom] of this.cardEls)
      (movingCards.has(id) ? moving : this.snapTargets).push(this.domRect(dom));
    for (const [id, dom] of this.elEls)
      (movingEls.has(id) ? moving : this.snapTargets).push(this.domRect(dom));
    if (!moving.length) {
      this.snapOrigin = null;
      return;
    }
    const x0 = Math.min(...moving.map((r) => r.x));
    const y0 = Math.min(...moving.map((r) => r.y));
    const x1 = Math.max(...moving.map((r) => r.x + r.w));
    const y1 = Math.max(...moving.map((r) => r.y + r.h));
    this.snapOrigin = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  private endSnap(): void {
    this.snapTargets = [];
    this.snapOrigin = null;
    this.dragRefresh = null;
    this.clearGuides();
  }

  private clearGuides(): void {
    for (const g of this.guideEls) g.remove();
    this.guideEls = [];
  }

  /**
   * 按住 Mod 时把位移修正到最近的对齐位置并画对齐线;未按住则原样返回、清掉对齐线。
   * 对齐基准:移动组外接矩形的 左/中/右、上/中/下,对齐其余对象的同类边。
   */
  private snapDelta(dx: number, dy: number, snap: boolean): { dx: number; dy: number } {
    this.clearGuides();
    const o = this.snapOrigin;
    if (!snap || !o || !this.snapTargets.length) return { dx, dy };
    const thr = SNAP_THRESHOLD / this.scale;
    const lines = (a: number, len: number) => [a, a + len / 2, a + len];

    const best = (mine: number[], key: "x" | "y", size: "w" | "h"): number | null => {
      let off: number | null = null;
      for (const t of this.snapTargets) {
        for (const tl of lines(t[key], t[size])) {
          for (const ml of mine) {
            const d = tl - ml;
            if (Math.abs(d) <= thr && (off === null || Math.abs(d) < Math.abs(off))) off = d;
          }
        }
      }
      return off;
    };
    const offX = best(lines(o.x + dx, o.w), "x", "w");
    const offY = best(lines(o.y + dy, o.h), "y", "h");
    if (offX !== null) dx += offX;
    if (offY !== null) dy += offY;

    const box: Rect = { x: o.x + dx, y: o.y + dy, w: o.w, h: o.h };
    if (offX !== null) this.drawGuides(box, "x");
    if (offY !== null) this.drawGuides(box, "y");
    return { dx, dy };
  }

  /** 画出与移动组对齐的线:axis="x" 为竖线,"y" 为横线 */
  private drawGuides(box: Rect, axis: "x" | "y"): void {
    const key = axis;
    const size = axis === "x" ? "w" : "h";
    const cross = axis === "x" ? "y" : "x";
    const crossSize = axis === "x" ? "h" : "w";
    const mine = [box[key], box[key] + box[size] / 2, box[key] + box[size]];
    const thick = 1 / this.scale;
    for (const pos of mine) {
      let lo = box[cross];
      let hi = box[cross] + box[crossSize];
      let hit = false;
      for (const t of this.snapTargets) {
        const tl = [t[key], t[key] + t[size] / 2, t[key] + t[size]];
        if (!tl.some((v) => Math.abs(v - pos) < 0.5)) continue;
        hit = true;
        lo = Math.min(lo, t[cross]);
        hi = Math.max(hi, t[cross] + t[crossSize]);
      }
      if (!hit) continue;
      const g = this.worldEl.createDiv({
        cls: `ghub-snap-guide ${axis === "x" ? "is-v" : "is-h"}`,
      });
      // 虚线的线段/间隔按屏幕像素换算,缩放后观感不变
      g.style.setProperty("--ghub-dash", `${4 / this.scale}px`);
      g.style.setProperty("--ghub-gap", `${3 / this.scale}px`);
      if (axis === "x") {
        g.style.left = `${pos - thick / 2}px`;
        g.style.top = `${lo}px`;
        g.style.width = `${thick}px`;
        g.style.height = `${hi - lo}px`;
      } else {
        g.style.left = `${lo}px`;
        g.style.top = `${pos - thick / 2}px`;
        g.style.width = `${hi - lo}px`;
        g.style.height = `${thick}px`;
      }
      this.guideEls.push(g);
    }
  }

  // ================= 框选 =================

  private clearSelection(): void {
    this.selectedIds.clear();
    this.selectedElIds.clear();
    for (const el of this.cardEls.values()) el.removeClass("is-selected");
    for (const el of this.elEls.values()) el.removeClass("is-selected");
  }

  /** 选中集总数(卡片+元素) */
  private selectionSize(): number {
    return this.selectedIds.size + this.selectedElIds.size;
  }

  /** 删除选中:卡片移出画布,元素删除 */
  private deleteSelection(): void {
    for (const id of this.selectedIds)
      this.store.setLayout(id, this.boardId, null, true);
    for (const id of this.selectedElIds) {
      this.stopScriptOf(id);
      this.store.deleteBoardElement(this.boardId, id);
    }
    this.selectedIds.clear();
    this.selectedElIds.clear();
    this.renderAll();
  }

  /** 屏幕矩形与卡片/元素求交,更新选中集(additive=按住 Ctrl/Shift 保留已有选择) */
  private updateMarqueeSelection(
    x: number,
    y: number,
    w: number,
    h: number,
    additive: boolean
  ): void {
    // 屏幕框 → 世界坐标
    const wx0 = (x - this.tx) / this.scale;
    const wy0 = (y - this.ty) / this.scale;
    const wx1 = (x + w - this.tx) / this.scale;
    const wy1 = (y + h - this.ty) / this.scale;
    const keep = additive ? new Set(this.selectedIds) : new Set<string>();
    const keepEl = additive ? new Set(this.selectedElIds) : new Set<string>();
    this.selectedIds = keep;
    this.selectedElIds = keepEl;
    for (const it of this.store.itemsOnBoard(this.boardId)) {
      const p = it.layouts[this.boardId];
      const cw = p.w || DEFAULT_CARD_W;
      // 实际渲染高度优先(音频/链接等 h=null 的旧数据按比例估会偏大,导致下方误选)
      const dom = this.cardEls.get(it.id);
      const ratio = it.w && it.h ? it.h / it.w : 0.75;
      const ch = p.h ?? dom?.offsetHeight ?? cw * ratio;
      const hit = p.x < wx1 && p.x + cw > wx0 && p.y < wy1 && p.y + ch > wy0;
      if (hit) this.selectedIds.add(it.id);
    }
    for (const el of this.store.boardElements(this.boardId)) {
      const dom = this.elEls.get(el.id);
      const ew = el.w || dom?.offsetWidth || 100;
      const eh =
        el.kind === "frame"
          ? el.h
          : el.kind === "script"
            ? el.h || dom?.offsetHeight || 200
            : (dom?.offsetHeight ?? 40);
      const hit = el.x < wx1 && el.x + ew > wx0 && el.y < wy1 && el.y + eh > wy0;
      if (hit) this.selectedElIds.add(el.id);
    }
    for (const [id, el] of this.cardEls)
      el.toggleClass("is-selected", this.selectedIds.has(id));
    for (const [id, el] of this.elEls)
      el.toggleClass("is-selected", this.selectedElIds.has(id));
  }

  private applyTransform(): void {
    this.worldEl.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.scale})`;
  }

  // ================= 渲染 =================

  /** 数据变更后的全量重渲染(外部订阅调用) */
  refresh(): void {
    this.renderAll();
  }

  private renderAll(): void {
    this.disposeScriptCards();
    this.worldEl.empty();
    this.cardEls.clear();
    this.elEls.clear();
    // 画框元素垫底
    for (const el of this.store.boardElements(this.boardId)) {
      if (el.kind === "frame") this.renderElement(el);
    }
    const items = this.store.itemsOnBoard(this.boardId);
    // 按 z 排序渲染,DOM 顺序即叠放次序
    items.sort(
      (a, b) => (a.layouts[this.boardId]?.z ?? 0) - (b.layouts[this.boardId]?.z ?? 0)
    );
    for (const it of items) this.renderCard(it);
    // 脚本卡片在资产卡片之上、文字之下
    for (const el of this.store.boardElements(this.boardId)) {
      if (el.kind === "script") this.renderElement(el);
    }
    // 文字元素置顶
    for (const el of this.store.boardElements(this.boardId)) {
      if (el.kind === "text") this.renderElement(el);
    }

    if (!items.length && !this.store.boardElements(this.boardId).length) {
      const empty = this.worldEl.createDiv({ cls: "ghub-canvas-empty" });
      empty.setText(
        t("canvasEmpty")
      );
    }
  }

  // ================= 画布元素(文字/画框) =================

  private renderElement(el: BoardElement): void {
    const node = this.worldEl.createDiv({
      cls: `ghub-cel ghub-cel-${el.kind}`,
      attr: { "data-id": el.id },
    });
    this.elEls.set(el.id, node);
    if (this.selectedElIds.has(el.id)) node.addClass("is-selected");
    node.style.left = `${el.x}px`;
    node.style.top = `${el.y}px`;
    node.style.width = `${el.w}px`;
    if (el.kind === "frame" || (el.kind === "script" && el.h))
      node.style.height = `${el.h}px`;
    if (el.kind === "script") node.toggleClass("has-fixed-h", !!el.h);
    if (el.kind === "text" && el.fontSize)
      node.style.setProperty("--cel-fs", `${el.fontSize}px`);
    if (el.kind === "text" && el.bold) node.addClass("is-bold");
    this.applyElementColor(node, el);

    let startEdit = (): void => {};
    if (el.kind === "script") {
      // 脚本卡片:头部/表单/输出由 script-card 渲染,不支持内联文字编辑
      if (this.scripts) {
        this.scriptCleanups.push(
          mountScriptCard(node, {
            app: this.app,
            services: this.scripts,
            boardId: this.boardId,
            el,
            saveValues: (values) => {
              el.values = values;
              this.store.updateBoardElement(this.boardId, el.id, { values }, true);
            },
          })
        );
      }
    } else {
      // 可编辑文本(text:正文;frame:左上角标题)
      // 默认不可编辑(保证单击可拖动),双击进入编辑
      const textEl = node.createDiv({
        cls: "ghub-cel-text",
        attr: { contenteditable: "false", spellcheck: "false" },
      });
      textEl.setText(el.text);
      if (el.kind === "text" && !el.text) {
        textEl.dataset.placeholder = t("textPlaceholder");
      }
      startEdit = () => {
        textEl.setAttribute("contenteditable", "true");
        node.addClass("is-editing");
        textEl.focus();
        // 光标移到末尾
        const range = document.createRange();
        range.selectNodeContents(textEl);
        range.collapse(false);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      };
      textEl.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startEdit();
      });
      node.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startEdit();
      });
      textEl.addEventListener("blur", () => {
        textEl.setAttribute("contenteditable", "false");
        node.removeClass("is-editing");
        const v = textEl.textContent ?? "";
        if (v !== el.text)
          this.store.updateBoardElement(this.boardId, el.id, { text: v }, true);
        el.text = v;
      });
      textEl.addEventListener("keydown", (e) => {
        e.stopPropagation(); // 空格等按键不触发画布平移
        if (e.key === "Escape") textEl.blur();
      });
      // 编辑中阻止拖拽;非编辑状态让事件冒泡给 node 以支持拖动
      textEl.addEventListener("pointerdown", (e) => {
        if (textEl.getAttribute("contenteditable") === "true") e.stopPropagation();
      });
    }

    // 拖拽移动(编辑中除外;选中集内则群体移动,含卡片)
    let dragging = false;
    let sx = 0;
    let sy = 0;
    let elOrigin: Map<string, { x: number; y: number }> = new Map();
    let cardOrigin: Map<string, { x: number; y: number }> = new Map();
    node.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (node.hasClass("is-editing")) return;
      if ((e.target as HTMLElement).closest(".ghub-cel-resize")) return;
      // 脚本卡片里的表单控件/输出区:交给控件自身(输入、选择文字)
      if (
        (e.target as HTMLElement).closest(
          "input, textarea, select, button, label, .ghub-script-log"
        )
      )
        return;
      // 点击未选中元素:清除框选(Ctrl 加选)
      if (!this.selectedElIds.has(el.id)) {
        if (e.ctrlKey || e.metaKey) {
          this.selectedElIds.add(el.id);
          node.addClass("is-selected");
        } else {
          this.clearSelection();
          this.selectedElIds.add(el.id);
          node.addClass("is-selected");
        }
      }
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      elOrigin = new Map();
      cardOrigin = new Map();
      if (this.selectedElIds.has(el.id)) {
        // 群体:选中的元素 + 选中的卡片一起动
        for (const id of this.selectedElIds) {
          const be = this.store
            .boardElements(this.boardId)
            .find((x) => x.id === id);
          if (be) elOrigin.set(id, { x: be.x, y: be.y });
        }
        for (const id of this.selectedIds) {
          const p = this.store.getItem(id)?.layouts[this.boardId];
          if (p) cardOrigin.set(id, { x: p.x, y: p.y });
        }
      } else {
        elOrigin.set(el.id, { x: el.x, y: el.y });
      }
      this.beginSnap(cardOrigin.keys(), elOrigin.keys());
      lastX = e.clientX;
      lastY = e.clientY;
      this.dragRefresh = (snap) => moveTo(lastX, lastY, snap);
      node.addClass("is-dragging");
      node.setPointerCapture(e.pointerId);
      e.stopPropagation();
    });
    let lastX = 0;
    let lastY = 0;
    const moveTo = (cx: number, cy: number, snap: boolean) => {
      const { dx, dy } = this.snapDelta(
        (cx - sx) / this.scale,
        (cy - sy) / this.scale,
        snap
      );
      for (const [id, o] of elOrigin) {
        const be = this.store
          .boardElements(this.boardId)
          .find((x) => x.id === id);
        const dom = this.elEls.get(id);
        if (!be || !dom) continue;
        be.x = o.x + dx;
        be.y = o.y + dy;
        dom.style.left = `${be.x}px`;
        dom.style.top = `${be.y}px`;
      }
      for (const [id, o] of cardOrigin) {
        const p = this.store.getItem(id)?.layouts[this.boardId];
        const dom = this.cardEls.get(id);
        if (!p || !dom) continue;
        p.x = o.x + dx;
        p.y = o.y + dy;
        dom.style.left = `${p.x}px`;
        dom.style.top = `${p.y}px`;
      }
    };
    node.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      lastX = e.clientX;
      lastY = e.clientY;
      moveTo(lastX, lastY, isSnapMod(e));
    });
    const endDrag = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      this.endSnap();
      node.removeClass("is-dragging");
      try {
        node.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      for (const id of elOrigin.keys()) {
        const be = this.store
          .boardElements(this.boardId)
          .find((x) => x.id === id);
        if (be)
          this.store.updateBoardElement(this.boardId, id, { x: be.x, y: be.y }, true);
      }
      // 同上:位置变更 quiet 落库,不触发画布重建
      for (const id of cardOrigin.keys()) {
        const p = this.store.getItem(id)?.layouts[this.boardId];
        if (p) this.store.setLayout(id, this.boardId, { ...p }, true);
      }
    };
    node.addEventListener("pointerup", endDrag);
    node.addEventListener("pointercancel", endDrag);

    // 缩放手柄
    const handle = node.createDiv({ cls: "ghub-cel-resize ghub-cnode-resize" });
    setIcon(handle, "move-diagonal-2");
    let resizing = false;
    let rw = 0;
    let rh = 0;
    node.addEventListener("pointerdown", (e) => {
      if (!(e.target as HTMLElement).closest(".ghub-cel-resize")) return;
      resizing = true;
      sx = e.clientX;
      sy = e.clientY;
      rw = el.w;
      rh = el.h || node.offsetHeight;
      node.setPointerCapture(e.pointerId);
      e.stopPropagation();
      e.preventDefault();
    });
    node.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      el.w = Math.max(80, rw + (e.clientX - sx) / this.scale);
      node.style.width = `${el.w}px`;
      if (el.kind === "frame" || el.kind === "script") {
        el.h = Math.max(el.kind === "script" ? 120 : 60, rh + (e.clientY - sy) / this.scale);
        node.style.height = `${el.h}px`;
        if (el.kind === "script") node.addClass("has-fixed-h");
      }
    });
    const endResize = (e: PointerEvent) => {
      if (!resizing) return;
      resizing = false;
      try {
        node.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      this.store.updateBoardElement(
        this.boardId,
        el.id,
        { w: el.w, h: el.h },
        true
      );
    };
    node.addEventListener("pointerup", endResize);
    node.addEventListener("pointercancel", endResize);

    // 右键菜单(选中集内右键 = 作用于整个选中集)
    node.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const inSelection =
        this.selectedElIds.has(el.id) && this.selectionSize() > 1;
      const menu = new Menu();
      if (inSelection) {
        // 群体操作
        menu.addItem((mi) =>
          mi.setTitle(t("colorMenu")).setIcon("palette").onClick(() => {
            this.showColorPicker(e.clientX, e.clientY, undefined, (color) => {
              for (const id of this.selectedElIds) {
                const be = this.store
                  .boardElements(this.boardId)
                  .find((x) => x.id === id);
                if (!be) continue;
                be.color = color || undefined;
                this.store.updateBoardElement(this.boardId, id, { color: be.color }, true);
                const dom = this.elEls.get(id);
                if (dom) this.applyElementColor(dom, be);
              }
            });
          })
        );
        const scriptCards = this.selectedScriptCards();
        if (scriptCards.length) {
          menu.addItem((mi) =>
            mi
              .setTitle(t("copyScriptCardsN", { n: scriptCards.length }))
              .setIcon("copy-plus")
              .onClick(() => this.copyScriptCards(scriptCards))
          );
        }
        menu.addSeparator();
        menu.addItem((mi) =>
          mi
            .setTitle(t("deleteSelection", { n: this.selectionSize() }))
            .setIcon("trash-2")
            .onClick(() => this.deleteSelection())
        );
        menu.showAtMouseEvent(e);
        return;
      }
      if (el.kind === "script") {
        this.fillScriptMenu(menu, el, node);
        menu.showAtMouseEvent(e);
        return;
      }
      menu.addItem((mi) =>
        mi.setTitle(t("editText")).setIcon("pencil").onClick(() => startEdit())
      );
      if (el.kind === "text") {
        // 加粗
        menu.addItem((mi) =>
          mi
            .setTitle(t("boldText"))
            .setIcon(el.bold ? "check" : "bold")
            .onClick(() => {
              el.bold = !el.bold;
              this.store.updateBoardElement(this.boardId, el.id, { bold: el.bold }, true);
              node.toggleClass("is-bold", !!el.bold);
            })
        );
        // 字号子菜单
        for (const size of [14, 18, 24, 32, 48, 64]) {
          menu.addItem((mi) =>
            mi
              .setTitle(t("fontSizeN", { n: size }))
              .setIcon((el.fontSize ?? 18) === size ? "check" : "type")
              .onClick(() => {
                el.fontSize = size;
                this.store.updateBoardElement(this.boardId, el.id, { fontSize: size }, true);
                node.style.setProperty("--cel-fs", `${size}px`);
              })
          );
        }
      }
      menu.addItem((mi) =>
        mi.setTitle(t("colorMenu")).setIcon("palette").onClick(() => {
          this.showColorPicker(e.clientX, e.clientY, el.color, (color) => {
            el.color = color || undefined;
            this.store.updateBoardElement(
              this.boardId,
              el.id,
              { color: el.color },
              true
            );
            this.applyElementColor(node, el);
          });
        })
      );
      menu.addSeparator();
      menu.addItem((mi) =>
        mi.setTitle(t("del")).setIcon("trash-2").onClick(() => {
          this.store.deleteBoardElement(this.boardId, el.id);
        })
      );
      menu.showAtMouseEvent(e);
    });
  }

  private fillScriptMenu(menu: Menu, el: BoardElement, node: HTMLElement): void {
    const scripts = this.scripts;
    const key = runKey(this.boardId, el.id);
    menu.addItem((mi) =>
      mi
        .setTitle(t("copyScriptCard"))
        .setIcon("copy-plus")
        .onClick(() => this.copyScriptCards([el]))
    );
    if (scripts) {
      menu.addItem((mi) =>
        mi.setTitle(t("changeScript")).setIcon("replace").onClick(() => this.changeScript(el))
      );
      menu.addItem((mi) =>
        mi.setTitle(t("reloadScript")).setIcon("refresh-cw").onClick(() => {
          if (el.script) scripts.registry.invalidate(el.script);
        })
      );
      menu.addSeparator();
      menu.addItem((mi) =>
        mi.setTitle(t("copyLog")).setIcon("copy").onClick(() => copyRunLog(scripts.runner, key))
      );
      menu.addItem((mi) =>
        mi.setTitle(t("clearLog")).setIcon("eraser").onClick(() => scripts.runner.reset(key))
      );
    }
    if (el.h) {
      // 恢复按内容自适应高度
      menu.addItem((mi) =>
        mi.setTitle(t("fitHeight")).setIcon("fold-vertical").onClick(() => {
          el.h = 0;
          node.style.removeProperty("height");
          node.removeClass("has-fixed-h");
          this.store.updateBoardElement(this.boardId, el.id, { h: 0 }, true);
        })
      );
    }
    menu.addSeparator();
    menu.addItem((mi) =>
      mi.setTitle(t("del")).setIcon("trash-2").onClick(() => {
        this.stopScriptOf(el.id);
        this.store.deleteBoardElement(this.boardId, el.id);
      })
    );
  }

  /** 色点弹出面板:直观色块,点击即选 */
  private showColorPicker(
    x: number,
    y: number,
    current: string | undefined,
    onPick: (color: string) => void
  ): void {
    const pop = document.body.createDiv({ cls: "ghub-colorpop" });
    pop.style.left = `${Math.min(x, window.innerWidth - 240)}px`;
    pop.style.top = `${Math.min(y, window.innerHeight - 60)}px`;
    for (const [color, labelKey] of ELEMENT_COLORS) {
      const label = t(labelKey);
      const dot = pop.createDiv({
        cls: "ghub-colordot" + ((current ?? "") === color ? " is-current" : ""),
        attr: { "aria-label": label, title: label },
      });
      if (color) dot.style.setProperty("--dot", color);
      else dot.addClass("is-default");
      dot.addEventListener("click", () => {
        onPick(color);
        close();
      });
    }
    const close = () => {
      pop.remove();
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("keydown", onKey, true);
    };
    const onOutside = (ev: PointerEvent) => {
      if (!pop.contains(ev.target as Node)) close();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") close();
    };
    // 延迟注册,避免当前这次右键的收尾事件立刻触发关闭
    window.setTimeout(() => {
      document.addEventListener("pointerdown", onOutside, true);
      window.addEventListener("keydown", onKey, true);
    }, 0);
  }

  private renderCard(it: GalleryItem): void {
    const pos = it.layouts[this.boardId];
    if (!pos) return;
    const node = this.worldEl.createDiv({ cls: "ghub-cnode" });
    const coveredLink = it.type === "link" && !!it.coverUrl;
    const flat =
      it.type === "audio" ||
      it.type === "note" ||
      (it.type === "link" && !coveredLink);
    if (flat) node.addClass("ghub-cnode-flat");
    this.cardEls.set(it.id, node);
    if (this.selectedIds.has(it.id)) node.addClass("is-selected");
    const freeform = flat;
    const ratio = coveredLink ? 9 / 16 : it.w && it.h ? it.h / it.w : 0.75;
    const width = pos.w || DEFAULT_CARD_W;
    const height =
      pos.h ?? (freeform ? (it.type === "audio" ? 96 : it.type === "note" ? 140 : 56) : width * ratio);
    node.style.left = `${pos.x}px`;
    node.style.top = `${pos.y}px`;
    node.style.width = `${width}px`;
    node.style.height = `${height}px`;

    // 内容
    if (it.type === "image" && it.path) {
      // 画布卡片同样走缩略图缓存(有则用,无则原图+后台生成)
      const img = node.createEl("img", {
        attr: {
          src: this.app.vault.adapter.getResourcePath(
            this.thumbs?.has(it.id) ? this.thumbs.path(it.id) : it.path
          ),
          alt: it.title || "",
          draggable: "false",
        },
      });
      if (this.thumbs && !this.thumbs.has(it.id)) {
        this.thumbs.ensure(it, (p) => {
          if (img.isConnected)
            img.src = this.app.vault.adapter.getResourcePath(p);
        });
      }
    } else if (it.type === "video" && it.path) {
      const v = node.createEl("video", {
        attr: { loop: "true", playsinline: "true", controls: "true" },
      });
      v.muted = true;
      v.preload = "metadata";
      v.src = this.app.vault.adapter.getResourcePath(it.path);
    } else if (it.type === "audio" && it.path) {
      const box = node.createDiv({ cls: "ghub-cnode-link ghub-cnode-audio" });
      const ic = box.createDiv({ cls: "ghub-linkbox-icon" });
      setIcon(ic, "music");
      box.createDiv({ text: it.title || "", cls: "ghub-cnode-link-t" });
      const audio = box.createEl("audio", {
        attr: { controls: "true", preload: "none" },
      });
      audio.src = this.app.vault.adapter.getResourcePath(it.path);
      audio.addEventListener("pointerdown", (e) => e.stopPropagation());
    } else if (it.type === "note") {
      const box = node.createDiv({ cls: "ghub-cnode-link ghub-cnode-note" });
      const ic = box.createDiv({ cls: "ghub-linkbox-icon" });
      setIcon(ic, "type");
      box.createDiv({ text: it.title || "", cls: "ghub-cnode-link-t" });
      if (it.note)
        box.createDiv({ text: it.note, cls: "ghub-cnode-note-body" });
    } else if (it.type === "link" && it.coverUrl) {
      const cover = node.createDiv({ cls: "ghub-cnode-link-cover" });
      const renderFallback = (): void => {
        cover.empty();
        cover.addClass("is-fallback");
        const ic = cover.createDiv({ cls: "ghub-linkbox-icon" });
        setIcon(ic, targetIcon(it.url ?? ""));
        cover.createDiv({
          text: it.title || it.url || "",
          cls: "ghub-cnode-link-t",
        });
      };
      const img = cover.createEl("img", {
        attr: {
          alt: it.title || "",
          draggable: "false",
          referrerpolicy: "no-referrer",
        },
      });
      img.addEventListener("error", renderFallback, { once: true });
      img.src = it.coverUrl;
      const badge = cover.createDiv({ cls: "ghub-link-cover-badge" });
      const badgeIcon = badge.createSpan();
      setIcon(badgeIcon, "link");
      badge.createSpan({ text: t("link") });
    } else if (it.type === "link") {
      const box = node.createDiv({ cls: "ghub-cnode-link" });
      const ic = box.createDiv({ cls: "ghub-linkbox-icon" });
      setIcon(ic, targetIcon(it.url ?? ""));
      box.createDiv({ text: it.title || it.url || "", cls: "ghub-cnode-link-t" });
    }

    // 标题条(悬停显示)
    node.createDiv({ cls: "ghub-cnode-title", text: it.title || "" });

    // ---- 拖拽移动(选中集内群体移动,含文字/画框元素) ----
    let dragging = false;
    let sx = 0;
    let sy = 0;
    /** 拖动开始时各参与卡片/元素的原始位置 */
    let dragOrigin: Map<string, { x: number; y: number }> = new Map();
    let dragElOrigin: Map<string, { x: number; y: number }> = new Map();
    let lastMoveX = 0;
    let lastMoveY = 0;
    let lastSnap = false;
    let moveRaf: number | null = null;
    node.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest(".ghub-cnode-resize")) return;
      const target = e.target as HTMLElement;
      if (target.tagName === "AUDIO") return;
      // 视频只在底部原生控制条一带放行点击,其余区域可以拖动卡片
      if (target.tagName === "VIDEO") {
        const rect = target.getBoundingClientRect();
        if ((rect.bottom - e.clientY) / this.scale <= VIDEO_CONTROLS_H) return;
      }
      // 点击未选中的卡片:清除框选(拖它自己);Ctrl 点击加选
      if (!this.selectedIds.has(it.id)) {
        if (e.ctrlKey || e.metaKey) {
          this.selectedIds.add(it.id);
          node.addClass("is-selected");
        } else {
          this.clearSelection();
          this.selectedIds.add(it.id);
          node.addClass("is-selected");
        }
      }
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      dragOrigin = new Map();
      dragElOrigin = new Map();
      if (this.selectedIds.has(it.id)) {
        // 群体:选中的卡片 + 选中的元素一起动
        for (const id of this.selectedIds) {
          const p = this.store.getItem(id)?.layouts[this.boardId];
          if (p) dragOrigin.set(id, { x: p.x, y: p.y });
        }
        for (const id of this.selectedElIds) {
          const be = this.store
            .boardElements(this.boardId)
            .find((x) => x.id === id);
          if (be) dragElOrigin.set(id, { x: be.x, y: be.y });
        }
      } else {
        dragOrigin.set(it.id, {
          x: it.layouts[this.boardId].x,
          y: it.layouts[this.boardId].y,
        });
      }
      this.beginSnap(dragOrigin.keys(), dragElOrigin.keys());
      lastMoveX = e.clientX;
      lastMoveY = e.clientY;
      this.dragRefresh = (snap) => {
        lastSnap = snap;
        scheduleMove();
      };
      node.addClass("is-dragging");
      node.setPointerCapture(e.pointerId);
      // 不在此处 bringToFront:拖动中 appendChild 会移动 DOM 节点,
      // 浏览器随即丢弃 pointer capture,导致鼠标移出卡片后拖动中断。
      // 先用 z-index 视觉置顶,松手后再真正调整 DOM/z 序。
      e.stopPropagation();
    });
    // 用最新指针坐标在 rAF 中合帧渲染,减少同帧多次布局,更跟手
    const scheduleMove = () => {
      if (moveRaf !== null) return;
      moveRaf = window.requestAnimationFrame(() => {
        moveRaf = null;
        const { dx, dy } = this.snapDelta(
          (lastMoveX - sx) / this.scale,
          (lastMoveY - sy) / this.scale,
          lastSnap
        );
        for (const [id, o] of dragOrigin) {
          const item = this.store.getItem(id);
          const p = item?.layouts[this.boardId];
          const el = this.cardEls.get(id);
          if (!p || !el) continue;
          p.x = o.x + dx;
          p.y = o.y + dy;
          el.style.left = `${p.x}px`;
          el.style.top = `${p.y}px`;
        }
        for (const [id, o] of dragElOrigin) {
          const be = this.store
            .boardElements(this.boardId)
            .find((x) => x.id === id);
          const dom = this.elEls.get(id);
          if (!be || !dom) continue;
          be.x = o.x + dx;
          be.y = o.y + dy;
          dom.style.left = `${be.x}px`;
          dom.style.top = `${be.y}px`;
        }
      });
    };
    node.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      lastMoveX = e.clientX;
      lastMoveY = e.clientY;
      lastSnap = isSnapMod(e);
      scheduleMove();
    });
    const endDrag = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      if (moveRaf !== null) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = null;
      }
      this.endSnap();
      node.removeClass("is-dragging");
      try {
        node.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      // 拖动结束后再真正置顶(DOM 移动 + z 序落库)
      this.bringToFront(it, node);
      // 位置全部 quiet 落库:拖动过程中 DOM 已就位,
      // 触发全量通知会导致画布 renderAll 重建(整屏闪一下),纯浪费
      const ids = [...dragOrigin.keys()];
      for (const id of ids) {
        const p = this.store.getItem(id)?.layouts[this.boardId];
        if (p) this.store.setLayout(id, this.boardId, { ...p }, true);
      }
      for (const id of dragElOrigin.keys()) {
        const be = this.store
          .boardElements(this.boardId)
          .find((x) => x.id === id);
        if (be)
          this.store.updateBoardElement(this.boardId, id, { x: be.x, y: be.y }, true);
      }
    };
    node.addEventListener("pointerup", endDrag);
    node.addEventListener("pointercancel", endDrag);

    // ---- 右下角缩放手柄(图片/视频等比;音频/链接自由缩放) ----
    const handle = node.createDiv({ cls: "ghub-cnode-resize" });
    setIcon(handle, "move-diagonal-2");
    let resizing = false;
    let rw = 0;
    let rh = 0;
    let rsy = 0;
    node.addEventListener("pointerdown", (e) => {
      if (!(e.target as HTMLElement).closest(".ghub-cnode-resize")) return;
      resizing = true;
      sx = e.clientX;
      rsy = e.clientY;
      const cur = it.layouts[this.boardId];
      rw = cur.w || DEFAULT_CARD_W;
      rh = cur.h ?? node.offsetHeight;
      node.setPointerCapture(e.pointerId);
      e.stopPropagation();
      e.preventDefault();
    });
    node.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      const cur = it.layouts[this.boardId];
      cur.w = Math.max(60, rw + (e.clientX - sx) / this.scale);
      if (freeform) {
        // 音频/链接:宽高独立
        cur.h = Math.max(40, rh + (e.clientY - rsy) / this.scale);
        node.style.width = `${cur.w}px`;
        node.style.height = `${cur.h}px`;
      } else {
        cur.h = null; // 保持宽高比
        node.style.width = `${cur.w}px`;
        node.style.height = `${cur.w * ratio}px`;
      }
    });
    const endResize = (e: PointerEvent) => {
      if (!resizing) return;
      resizing = false;
      try {
        node.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const cur = it.layouts[this.boardId];
      this.store.setLayout(it.id, this.boardId, { ...cur }, true);
    };
    node.addEventListener("pointerup", endResize);
    node.addEventListener("pointercancel", endResize);

    // ---- 双击详情 ----
    node.addEventListener("dblclick", () => {
      new DetailModal(this.app, this.store, this.importer, it, this.getTheme()).open();
    });

    // ---- 右键菜单(在选中集内右键 = 作用于整个选中集) ----
    node.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const inSelection =
        this.selectedIds.has(it.id) && this.selectionSize() > 1;
      const menu = new Menu();
      if (inSelection) {
        menu.addItem((mi) =>
          mi
            .setTitle(t("deleteSelection", { n: this.selectionSize() }))
            .setIcon("trash-2")
            .onClick(() => this.deleteSelection())
        );
        menu.showAtMouseEvent(e);
        return;
      }
      menu.addItem((mi) =>
        mi.setTitle(t("bringToFront")).setIcon("arrow-up-to-line").onClick(() => {
          this.bringToFront(it, node);
        })
      );
      menu.addItem((mi) =>
        mi.setTitle(t("sendToBack")).setIcon("arrow-down-to-line").onClick(() => {
          const min = Math.min(
            0,
            ...this.store
              .itemsOnBoard(this.boardId)
              .map((x) => x.layouts[this.boardId]?.z ?? 0)
          );
          const cur = it.layouts[this.boardId];
          cur.z = min - 1;
          this.store.setLayout(it.id, this.boardId, { ...cur }, true);
          this.worldEl.insertBefore(node, this.worldEl.firstChild);
        })
      );
      if (canOpen(it)) {
        menu.addItem((mi) =>
          mi.setTitle(t("open")).setIcon("external-link").onClick(() => openItem(this.app, it))
        );
      }
      if (canRevealOrigin(it)) {
        menu.addItem((mi) =>
          mi.setTitle(t("openOrigin")).setIcon("folder-open").onClick(() => revealOrigin(this.app, it))
        );
      }
      menu.addItem((mi) =>
        mi.setTitle(t("openDetail")).setIcon("info").onClick(() => {
          new DetailModal(this.app, this.store, this.importer, it, this.getTheme()).open();
        })
      );
      menu.addSeparator();
      menu.addItem((mi) =>
        mi.setTitle(t("removeFromBoard")).setIcon("x").onClick(() => {
          this.store.setLayout(it.id, this.boardId, null);
        })
      );
      if (it.path) {
        menu.addItem((mi) =>
          mi.setTitle(t("deleteFilesN", { label: "" })).setIcon("trash-2").onClick(() => {
            this.onDeleteFiles([it]);
          })
        );
      }
      menu.showAtMouseEvent(e);
    });
  }

  private bringToFront(it: GalleryItem, node: HTMLElement): void {
    const max = Math.max(
      0,
      ...this.store
        .itemsOnBoard(this.boardId)
        .map((x) => x.layouts[this.boardId]?.z ?? 0)
    );
    const cur = it.layouts[this.boardId];
    if (cur.z <= max && this.worldEl.lastChild !== node) {
      cur.z = max + 1;
      this.store.setLayout(it.id, this.boardId, { ...cur }, true);
      this.worldEl.appendChild(node);
    }
  }

  // ================= 视口 =================

  /** 视口中心对应的世界坐标(供"发送到画布"落点) */
  centerWorld(): { x: number; y: number } {
    const rect = this.hostEl.getBoundingClientRect();
    return {
      x: (rect.width / 2 - this.tx) / this.scale,
      y: (rect.height / 2 - this.ty) / this.scale,
    };
  }

  /** 缩放平移到能看到全部卡片 */
  fitAll(animated = true): void {
    const items = this.store.itemsOnBoard(this.boardId);
    if (!items.length) {
      this.tx = 40;
      this.ty = 40;
      this.scale = 1;
      this.applyTransform();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const it of items) {
      const p = it.layouts[this.boardId];
      const ratio = it.w && it.h ? it.h / it.w : 0.75;
      const w = p.w || DEFAULT_CARD_W;
      const h = p.h ?? w * ratio;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + w);
      maxY = Math.max(maxY, p.y + h);
    }
    const rect = this.hostEl.getBoundingClientRect();
    const pad = 60;
    const sw = (rect.width - pad * 2) / (maxX - minX || 1);
    const sh = (rect.height - pad * 2) / (maxY - minY || 1);
    this.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(sw, sh, 1.5)));
    this.tx = (rect.width - (maxX - minX) * this.scale) / 2 - minX * this.scale;
    this.ty = (rect.height - (maxY - minY) * this.scale) / 2 - minY * this.scale;
    if (animated) {
      this.worldEl.addClass("is-fitting");
      window.setTimeout(() => this.worldEl.removeClass("is-fitting"), 260);
    }
    this.applyTransform();
  }

  /** 把条目放到画布(视口中心错开排列) */
  addItems(items: GalleryItem[]): number {
    const center = this.centerWorld();
    let added = 0;
    const maxZ = Math.max(
      0,
      ...this.store
        .itemsOnBoard(this.boardId)
        .map((x) => x.layouts[this.boardId]?.z ?? 0)
    );
    items.forEach((it, i) => {
      if (it.layouts[this.boardId]) return; // 已在画布上
      const flat =
        it.type === "audio" ||
        it.type === "note" ||
        (it.type === "link" && !it.coverUrl);
      const pos: LayoutPos = {
        x: center.x - DEFAULT_CARD_W / 2 + (i % 4) * 40,
        y: center.y - 120 + Math.floor(i / 4) * 40 + i * 12,
        w: flat ? 240 : DEFAULT_CARD_W,
        h: flat ? (it.type === "audio" ? 96 : it.type === "note" ? 140 : 56) : null,
        z: maxZ + 1 + i,
      };
      this.store.setLayout(it.id, this.boardId, pos, i < items.length - 1);
      added++;
    });
    return added;
  }
}
