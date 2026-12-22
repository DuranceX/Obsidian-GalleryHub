import { App, FuzzySuggestModal, Notice, setIcon } from "obsidian";
import { t } from "./i18n";
import { AiConfig } from "./ai-client";
import { readGuide } from "./script-ai";
import { innerScrollWantsWheel } from "./wheel";
import { AiAssistPanel } from "./script-ai-panel";
import { BoardElement, typeFromExt } from "./types";
import {
  RunState,
  ScriptEntry,
  ScriptInput,
  ScriptRegistry,
  ScriptRunner,
  ScriptSpec,
  ScriptValue,
  basename,
  canRunScripts,
  hasExtension,
  initialValue,
  isDirectoryPath,
  localFileUrl,
  pickSystemPaths,
  scriptsDir,
  systemPathOfFile,
  validateValues,
} from "./scripts";

export interface ScriptServices {
  registry: ScriptRegistry;
  runner: ScriptRunner;
  /** 设置里的 AI 接口配置(含密钥);未配置时抛出说明 */
  aiConfig: () => AiConfig;
}

/** 列表最多显示的输出行(运行器保留更多,复制输出时全部带上) */
const VISIBLE_LINES = 200;

export function runKey(boardId: string, elId: string): string {
  return `${boardId}:${elId}`;
}

// ================= 选择脚本 =================

class ScriptPickModal extends FuzzySuggestModal<ScriptEntry> {
  private entries: ScriptEntry[];
  private onPick: (e: ScriptEntry) => void;

  constructor(app: App, entries: ScriptEntry[], onPick: (e: ScriptEntry) => void) {
    super(app);
    this.entries = entries;
    this.onPick = onPick;
    this.setPlaceholder(t("pickScript"));
  }

  getItems(): ScriptEntry[] {
    return this.entries;
  }

  getItemText(e: ScriptEntry): string {
    return `${e.spec?.name ?? e.path} ${e.path} ${e.spec?.description ?? ""}`;
  }

  renderSuggestion(match: { item: ScriptEntry }, el: HTMLElement): void {
    const e = match.item;
    el.addClass("ghub-script-suggest");
    el.createDiv({ text: e.spec?.name ?? e.path, cls: "ghub-script-suggest-name" });
    el.createDiv({
      text: e.error ? `⚠ ${e.error}` : e.spec?.description || e.path,
      cls: "ghub-script-suggest-desc" + (e.error ? " is-error" : ""),
    });
    if (e.spec?.description) {
      el.createDiv({ text: e.path, cls: "ghub-script-suggest-path" });
    }
  }

  onChooseItem(e: ScriptEntry): void {
    this.onPick(e);
  }
}

/** 列出脚本并让用户挑一个;目录为空时提示放置位置 */
export async function chooseScript(
  app: App,
  registry: ScriptRegistry,
  onPick: (path: string) => void
): Promise<void> {
  await registry.ensureDir();
  const entries = await registry.list();
  if (!entries.length) {
    new Notice(t("noScripts", { dir: scriptsDir() }), 8000);
    return;
  }
  new ScriptPickModal(app, entries, (e) => onPick(e.path)).open();
}

// ================= 卡片内容 =================

interface MountOptions {
  app: App;
  services: ScriptServices;
  boardId: string;
  el: BoardElement;
  /** 输入值变更后持久化(quiet,不触发画布重建) */
  saveValues: (values: Record<string, ScriptValue>) => void;
}

/**
 * 在画布元素节点内渲染脚本卡片(头部/表单/输出),返回清理函数。
 * 运行状态存在 ScriptRunner 中,卡片 DOM 重建时重新订阅即可恢复显示。
 */
export function mountScriptCard(node: HTMLElement, opts: MountOptions): () => void {
  const { app, services, boardId, el } = opts;
  const key = runKey(boardId, el.id);
  const cleanups: Array<() => void> = [];
  const runnable = canRunScripts(app);

  const head = node.createDiv({ cls: "ghub-script-head" });
  const icon = head.createDiv({ cls: "ghub-script-icon" });
  setIcon(icon, "terminal");
  const titles = head.createDiv({ cls: "ghub-script-titles" });
  const nameEl = titles.createDiv({ cls: "ghub-script-name", text: el.script ?? "" });
  const fileEl = titles.createDiv({ cls: "ghub-script-file", text: el.script ?? "" });
  const statusEl = head.createDiv({ cls: "ghub-script-status" });
  const runBtn = head.createEl("button", { cls: "ghub-script-run" });
  const body = node.createDiv({ cls: "ghub-script-body" });

  // 卡片内的交互不触发画布拖拽/平移/快捷键
  const stop = (e: Event) => e.stopPropagation();
  for (const ev of ["pointerdown", "dblclick", "keydown", "keyup"]) {
    body.addEventListener(ev, stop);
  }
  runBtn.addEventListener("pointerdown", stop);
  // 只有多行输入、列表、输出区这类组件在该方向上还能滚动时才抢滚轮;
  // 卡片内容区本身不拦截,其余情况(含滚到头)交给画布缩放/平移
  body.addEventListener(
    "wheel",
    (e) => {
      if (innerScrollWantsWheel(e, node, body)) e.stopPropagation();
    },
    { passive: true }
  );
  runBtn.addEventListener("dblclick", stop);

  let spec: ScriptSpec | null = null;
  const values: Record<string, ScriptValue> = { ...(el.values ?? {}) };
  let fieldset: HTMLFieldSetElement | null = null;
  let logEl: HTMLElement | null = null;
  let progressEl: HTMLElement | null = null;
  let metaEl: HTMLElement | null = null;
  let tickTimer: number | null = null;
  let disposed = false;
  let aiPanel: AiAssistPanel | null = null;
  let aiPanelFor = "";

  const setValue = (id: string, v: ScriptValue) => {
    values[id] = v;
    opts.saveValues({ ...values });
  };

  const renderStatus = (s: RunState) => {
    const stopping = s.status === "running" && s.stopping;
    node.toggleClass("is-running", s.status === "running");
    node.toggleClass("is-failed", s.status === "failed");
    node.toggleClass("is-success", s.status === "success");
    statusEl.className = `ghub-script-status is-${s.status}`;
    statusEl.setText(
      stopping
        ? t("scriptStopping")
        : {
            idle: t("scriptIdle"),
            running: t("scriptRunning"),
            success: t("scriptSuccess"),
            failed: t("scriptFailed"),
            stopped: t("scriptStopped"),
          }[s.status]
    );
    runBtn.empty();
    const running = s.status === "running";
    setIcon(runBtn, running ? "square" : "play");
    runBtn.toggleClass("is-stop", running);
    const label = running ? t("scriptStop") : t("scriptRun");
    runBtn.setAttribute("aria-label", label);
    runBtn.setAttribute("title", runnable ? label : t("scriptDesktopOnly"));
    runBtn.disabled = !runnable || (!running && !spec) || stopping;
    if (fieldset) fieldset.disabled = running;
  };

  const renderOutput = (s: RunState) => {
    if (!logEl || !progressEl || !metaEl) return;
    // 进度
    const showProgress = s.status === "running" || s.progress !== null;
    progressEl.toggleClass("is-hidden", !showProgress);
    progressEl.toggleClass("is-indeterminate", s.progress === null);
    const bar = progressEl.querySelector<HTMLElement>(".ghub-script-progress-fill");
    if (bar) bar.style.width = s.progress === null ? "" : `${s.progress}%`;
    const ptext = progressEl.querySelector<HTMLElement>(".ghub-script-progress-text");
    ptext?.setText(
      s.progress === null ? s.progressText : `${Math.round(s.progress)}%  ${s.progressText}`.trim()
    );

    // 日志:贴底时跟随滚动
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 24;
    logEl.empty();
    const lines = s.lines.slice(-VISIBLE_LINES);
    if (!lines.length && !s.error) {
      logEl.createDiv({ cls: "ghub-script-log-empty", text: t("scriptNoOutput") });
    }
    for (const ln of lines) {
      logEl.createDiv({
        cls: "ghub-script-line" + (ln.err ? " is-err" : "") + (ln.sys ? " is-sys" : ""),
        text: ln.text || " ",
      });
    }
    if (s.error) logEl.createDiv({ cls: "ghub-script-line is-err is-sys", text: s.error });
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;

    renderMeta(s);
  };

  const renderMeta = (s: RunState) => {
    if (!metaEl) return;
    const parts: string[] = [];
    if (s.startedAt) {
      const end = s.endedAt ?? Date.now();
      parts.push(t("scriptDuration", { s: ((end - s.startedAt) / 1000).toFixed(1) }));
    }
    if (s.exitCode !== null) parts.push(t("scriptExit", { code: s.exitCode }));
    if (s.outputs.imported) parts.push(t("scriptOutputsN", { n: s.outputs.imported }));
    if (s.outputs.failed) parts.push(t("scriptOutputsFailedN", { n: s.outputs.failed }));
    metaEl.setText(parts.join(" · "));
  };

  const onState = (s: RunState) => {
    if (disposed) return;
    renderStatus(s);
    renderOutput(s);
    if (s.status === "running" && tickTimer === null) {
      tickTimer = window.setInterval(() => renderMeta(services.runner.state(key)), 1000);
    } else if (s.status !== "running" && tickTimer !== null) {
      window.clearInterval(tickTimer);
      tickTimer = null;
    }
  };

  runBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (services.runner.isRunning(key)) {
      services.runner.stop(key);
      return;
    }
    if (!spec) return;
    const merged: Record<string, ScriptValue> = {};
    for (const inp of spec.inputs) merged[inp.id] = values[inp.id] ?? initialValue(inp);
    const err = validateValues(spec, merged);
    if (err) {
      new Notice(err, 5000);
      return;
    }
    services.runner.run(key, spec, merged, { boardId, elId: el.id });
  });

  const buildBody = (entry: ScriptEntry) => {
    body.empty();
    spec = entry.spec;
    if (!spec) {
      nameEl.setText(el.script ?? "");
      body.createDiv({
        cls: "ghub-script-error",
        text: entry.error ?? t("scriptMissing", { path: el.script ?? "" }),
      });
    } else {
      nameEl.setText(spec.name);
      if (spec.description) body.createDiv({ cls: "ghub-script-desc", text: spec.description });
      fieldset = body.createEl("fieldset", { cls: "ghub-script-form" });
      if (!spec.inputs.length) {
        fieldset.createDiv({ cls: "ghub-script-hint", text: t("scriptNoInputs") });
      }
      for (const inp of spec.inputs) renderField(fieldset, inp);
    }
    fileEl.setText(el.script ?? "");

    const out = body.createDiv({ cls: "ghub-script-out" });
    progressEl = out.createDiv({ cls: "ghub-script-progress is-hidden" });
    progressEl.createDiv({ cls: "ghub-script-progress-track" }).createDiv({
      cls: "ghub-script-progress-fill",
    });
    progressEl.createDiv({ cls: "ghub-script-progress-text" });
    logEl = out.createDiv({ cls: "ghub-script-log" });
    metaEl = out.createDiv({ cls: "ghub-script-meta" });
    onState(services.runner.state(key));
  };

  /** 仓库相对路径 → 绝对路径(仅用于显示缩略图) */
  const absForDisplay = (p: string): string => {
    const vault = services.registry.vaultAbs();
    if (!vault || /^([a-zA-Z]:[\\/]|[\\/])/.test(p)) return p;
    return `${vault}/${p}`;
  };

  /** 拖入的系统文件按输入项类型过滤;返回接受的路径与被拒数量 */
  const acceptDropped = (inp: ScriptInput, files: FileList | null): { ok: string[]; rejected: number } => {
    const ok: string[] = [];
    let rejected = 0;
    for (const f of Array.from(files ?? [])) {
      const path = systemPathOfFile(f);
      const dir = path ? isDirectoryPath(path) : null;
      const fits =
        !!path &&
        (inp.type === "folder"
          ? dir === true
          : dir !== true && (!inp.extensions?.length || hasExtension(path, inp.extensions)));
      if (fits) ok.push(path);
      else rejected++;
    }
    return { ok, rejected };
  };

  /** 允许把系统文件拖到某个区域;阻止画布把它当成导入 */
  const makeDropTarget = (
    target: HTMLElement,
    inp: ScriptInput,
    onPaths: (paths: string[]) => void,
    isInternal: (e: DragEvent) => boolean = () => false
  ) => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
    target.addEventListener("dragover", (e) => {
      if (isInternal(e) || !hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = runnable ? "copy" : "none";
      target.addClass("is-dragover");
    });
    target.addEventListener("dragleave", (e) => {
      if (!target.contains(e.relatedTarget as Node | null)) target.removeClass("is-dragover");
    });
    target.addEventListener("drop", (e) => {
      if (isInternal(e) || !hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      target.removeClass("is-dragover");
      if (fieldset?.disabled) return;
      const { ok, rejected } = acceptDropped(inp, e.dataTransfer?.files ?? null);
      if (rejected) new Notice(t("scriptDropRejected", { n: rejected }), 4000);
      if (ok.length) onPaths(ok);
    });
  };

  const renderPathSingle = (row: HTMLElement, inp: ScriptInput, cur: string) => {
    const wrap = row.createDiv({ cls: "ghub-script-path" });
    const field = wrap.createEl("input", {
      attr: { type: "text", placeholder: inp.placeholder ?? t("scriptFilePlaceholder") },
    });
    field.value = cur;
    const commit = () => setValue(inp.id, field.value);
    field.addEventListener("input", commit);
    const browse = wrap.createEl("button", {
      cls: "ghub-script-browse",
      attr: { "aria-label": t("scriptBrowse"), title: t("scriptBrowse"), type: "button" },
    });
    setIcon(browse, inp.type === "folder" ? "folder-open" : "file-search");
    browse.disabled = !runnable;
    browse.addEventListener("click", () => {
      void pickSystemPaths({ folder: inp.type === "folder", multiple: false, extensions: inp.extensions }).then(
        (paths) => {
          if (!paths.length) return;
          field.value = paths[0];
          commit();
        }
      );
    });
    makeDropTarget(wrap, inp, (paths) => {
      field.value = paths[0];
      commit();
    });
  };

  const renderPathList = (row: HTMLElement, labelRow: HTMLElement, inp: ScriptInput, initial: string[]) => {
    const items = [...initial];
    const counter = inp.max !== undefined ? labelRow.createSpan({ cls: "ghub-script-count" }) : null;
    const box = row.createDiv({ cls: "ghub-script-files" });
    const listEl = box.createDiv({ cls: "ghub-script-files-list" });
    const isImage = (p: string) => inp.type === "file" && typeFromExt(basename(p).split(".").pop() ?? "") === "image";
    const DRAG_TYPE = "application/x-ghub-script-path";
    let dragFrom = -1;

    const commit = () => {
      setValue(inp.id, [...items]);
      render();
    };
    const add = (paths: string[]) => {
      let added = 0;
      for (const p of paths) {
        if (items.includes(p)) continue;
        if (inp.max !== undefined && items.length >= inp.max) {
          new Notice(t("scriptMaxReached", { n: inp.max }), 4000);
          break;
        }
        items.push(p);
        added++;
      }
      if (added) commit();
    };

    const render = () => {
      listEl.empty();
      if (counter) counter.setText(`${items.length} / ${inp.max}`);
      if (!items.length) {
        listEl.createDiv({
          cls: "ghub-script-files-empty",
          text: inp.type === "folder" ? t("scriptDropHintFolder") : t("scriptDropHint"),
        });
      }
      items.forEach((p, i) => {
        const it = listEl.createDiv({ cls: "ghub-script-file-row", attr: { draggable: "true", title: p } });
        it.createSpan({ cls: "ghub-script-file-idx", text: String(i + 1) });
        const thumb = it.createDiv({ cls: "ghub-script-file-thumb" });
        if (isImage(p)) {
          const img = thumb.createEl("img", { attr: { alt: "", draggable: "false" } });
          img.addEventListener("error", () => {
            img.remove();
            setIcon(thumb, "image-off");
          });
          img.src = localFileUrl(absForDisplay(p));
        } else {
          setIcon(thumb, inp.type === "folder" ? "folder" : "file");
        }
        const text = it.createDiv({ cls: "ghub-script-file-text" });
        text.createDiv({ cls: "ghub-script-file-name", text: basename(p) });
        const parent = p.slice(0, Math.max(0, p.length - basename(p).length)).replace(/[\\/]+$/, "");
        if (parent) text.createDiv({ cls: "ghub-script-file-dir", text: parent });
        const rm = it.createEl("button", {
          cls: "ghub-script-file-rm",
          attr: { type: "button", "aria-label": t("scriptRemove"), title: t("scriptRemove") },
        });
        setIcon(rm, "x");
        rm.addEventListener("click", () => {
          items.splice(i, 1);
          commit();
        });

        // 拖动调整顺序(顺序即 <Picture N> 编号)
        it.addEventListener("dragstart", (e) => {
          dragFrom = i;
          e.dataTransfer?.setData(DRAG_TYPE, String(i));
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
          it.addClass("is-dragging");
        });
        it.addEventListener("dragend", () => {
          dragFrom = -1;
          it.removeClass("is-dragging");
          listEl.querySelectorAll(".is-drop-before, .is-drop-after").forEach((n) =>
            n.removeClass("is-drop-before", "is-drop-after")
          );
        });
        it.addEventListener("dragover", (e) => {
          if (dragFrom < 0) return;
          e.preventDefault();
          e.stopPropagation();
          const r = it.getBoundingClientRect();
          const after = e.clientY > r.top + r.height / 2;
          it.toggleClass("is-drop-after", after);
          it.toggleClass("is-drop-before", !after);
        });
        it.addEventListener("dragleave", () => it.removeClass("is-drop-before", "is-drop-after"));
        it.addEventListener("drop", (e) => {
          if (dragFrom < 0) return;
          e.preventDefault();
          e.stopPropagation();
          const r = it.getBoundingClientRect();
          let to = e.clientY > r.top + r.height / 2 ? i + 1 : i;
          const [moved] = items.splice(dragFrom, 1);
          if (dragFrom < to) to--;
          items.splice(to, 0, moved);
          dragFrom = -1;
          commit();
        });
      });
    };

    const foot = box.createDiv({ cls: "ghub-script-files-foot" });
    const addBtn = foot.createEl("button", { cls: "ghub-script-files-add", attr: { type: "button" } });
    setIcon(addBtn.createSpan(), inp.type === "folder" ? "folder-plus" : "file-plus");
    addBtn.createSpan({ text: inp.type === "folder" ? t("scriptAddFolders") : t("scriptAddFiles") });
    addBtn.disabled = !runnable;
    addBtn.addEventListener("click", () => {
      void pickSystemPaths({ folder: inp.type === "folder", multiple: true, extensions: inp.extensions }).then(add);
    });
    const pathInput = foot.createEl("input", {
      cls: "ghub-script-files-input",
      attr: { type: "text", placeholder: inp.placeholder ?? t("scriptPathInputHint") },
    });
    pathInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      const v = pathInput.value.trim().replace(/^(["'])(.*)\1$/, "$2");
      if (!v) return;
      pathInput.value = "";
      add([v]);
    });

    makeDropTarget(box, inp, add, () => dragFrom >= 0);
    render();
  };

  const IMAGE_EXTS = ["png", "jpg", "jpeg", "webp", "gif"];

  /** 文本框标签行右侧的 AI 辅助入口:弹层里生成建议,可替换/追加,并能撤销 */
  const attachAssist = (
    labelRow: HTMLElement,
    inp: ScriptInput,
    field: HTMLInputElement | HTMLTextAreaElement
  ) => {
    const assist = inp.assist;
    if (!assist) return;
    const tools = labelRow.createSpan({ cls: "ghub-ai-tools" });
    let undoText: string | null = null;
    const undoBtn = tools.createEl("button", {
      cls: "ghub-ai-undo is-hidden",
      text: t("aiUndo"),
      attr: { type: "button" },
    });
    undoBtn.addEventListener("click", () => {
      if (undoText === null) return;
      field.value = undoText;
      setValue(inp.id, undoText);
      undoText = null;
      undoBtn.addClass("is-hidden");
    });
    const btn = tools.createEl("button", {
      attr: {
        type: "button",
        "aria-label": t("aiAssist"),
        title: runnable ? t("aiAssist") : t("aiDesktopOnly"),
      },
    });
    setIcon(btn.createSpan(), "sparkles");
    btn.createSpan({ text: "AI" });
    btn.disabled = !runnable;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fields: Array<{ label: string; text: string }> = [];
      const images: string[] = [];
      for (const id of assist.context) {
        const src = spec?.inputs.find((x) => x.id === id);
        if (!src) continue;
        const v = values[id] ?? initialValue(src);
        if (src.type === "file" || src.type === "folder") {
          const paths = Array.isArray(v) ? v : v ? [String(v)] : [];
          for (const p of paths) if (hasExtension(p, IMAGE_EXTS)) images.push(absForDisplay(p));
          continue;
        }
        fields.push({ label: src.label, text: Array.isArray(v) ? v.join(", ") : String(v) });
      }
      if (aiPanel && aiPanelFor === inp.id) {
        aiPanel.close();
        return;
      }
      aiPanel?.close();
      const panel = new AiAssistPanel(node, {
        title: inp.label,
        anchor: field,
        current: field.value,
        imageCount: images.length,
        buildRequest: (instruction, current) => {
          const scriptsAbs = services.registry.absDir();
          if (assist.guide && !scriptsAbs) throw new Error(t("aiDesktopOnly"));
          return {
            config: services.aiConfig(),
            guide: readGuide(scriptsAbs ?? "", assist.guide),
            instruction,
            current,
            fields,
            images,
          };
        },
        onApply: (text, mode) => {
          undoText = field.value;
          field.value =
            mode === "append" && field.value.trim()
              ? `${field.value.replace(/\s+$/, "")}\n${text}`
              : text;
          setValue(inp.id, field.value);
          undoBtn.removeClass("is-hidden");
          new Notice(t("aiApplied"), 4000);
        },
        onClose: () => {
          if (aiPanel === panel) {
            aiPanel = null;
            aiPanelFor = "";
          }
        },
      });
      aiPanel = panel;
      aiPanelFor = inp.id;
      panel.open();
    });
  };

  const renderField = (parent: HTMLElement, inp: ScriptInput) => {
    const row = parent.createDiv({ cls: `ghub-script-field is-${inp.type}` });
    const name = `ghub-${el.id}-${inp.id}`;
    const cur = values[inp.id] ?? initialValue(inp);
    const labelRow = row.createDiv({ cls: "ghub-script-label" });
    labelRow.createSpan({ text: inp.label });
    if (inp.required) labelRow.createSpan({ cls: "ghub-script-req", text: "*" });

    switch (inp.type) {
      case "text":
      case "number": {
        const input = row.createEl("input", {
          attr: {
            type: inp.type === "number" ? "number" : "text",
            placeholder: inp.placeholder ?? "",
            id: name,
          },
        });
        if (inp.min !== undefined) input.min = String(inp.min);
        if (inp.max !== undefined) input.max = String(inp.max);
        if (inp.step !== undefined) input.step = String(inp.step);
        input.value = String(cur);
        if (inp.assist) attachAssist(labelRow, inp, input);
        input.addEventListener("input", () =>
          setValue(inp.id, inp.type === "number" && input.value !== "" ? Number(input.value) : input.value)
        );
        break;
      }
      case "textarea": {
        const ta = row.createEl("textarea", { attr: { rows: "3", placeholder: inp.placeholder ?? "" } });
        ta.value = String(cur);
        ta.addEventListener("input", () => setValue(inp.id, ta.value));
        if (inp.assist) attachAssist(labelRow, inp, ta);
        break;
      }
      case "select": {
        const sel = row.createEl("select");
        for (const o of inp.options) sel.createEl("option", { value: o.value, text: o.label });
        sel.value = String(cur);
        sel.addEventListener("change", () => setValue(inp.id, sel.value));
        break;
      }
      case "radio":
      case "checkbox": {
        const group = row.createDiv({ cls: "ghub-script-choices" });
        const selected = new Set(Array.isArray(cur) ? cur : [String(cur)]);
        for (const o of inp.options) {
          const lab = group.createEl("label", { cls: "ghub-script-choice" });
          const box = lab.createEl("input", {
            attr: { type: inp.type, name, value: o.value },
          });
          box.checked = selected.has(o.value);
          lab.createSpan({ text: o.label });
          box.addEventListener("change", () => {
            if (inp.type === "radio") {
              setValue(inp.id, o.value);
              return;
            }
            const picked = Array.from(
              group.querySelectorAll<HTMLInputElement>("input:checked")
            ).map((x) => x.value);
            setValue(inp.id, picked);
          });
        }
        break;
      }
      case "toggle": {
        const lab = row.createEl("label", { cls: "ghub-script-toggle" });
        const box = lab.createEl("input", { attr: { type: "checkbox" } });
        box.checked = cur === true;
        lab.createSpan({ cls: "ghub-script-toggle-track" });
        box.addEventListener("change", () => setValue(inp.id, box.checked));
        // 开关挪到标签行右侧
        labelRow.appendChild(lab);
        break;
      }
      case "file":
      case "folder": {
        if (inp.multiple) renderPathList(row, labelRow, inp, Array.isArray(cur) ? cur : []);
        else renderPathSingle(row, inp, Array.isArray(cur) ? (cur[0] ?? "") : String(cur));
        break;
      }
    }
    if (inp.description) row.createDiv({ cls: "ghub-script-help", text: inp.description });
  };

  cleanups.push(services.runner.subscribe(key, onState));
  // 先按缓存显示,再异步读取脚本声明
  renderStatus(services.runner.state(key));
  if (el.script) {
    void services.registry.get(el.script).then((entry) => {
      if (!disposed) buildBody(entry);
    });
  } else {
    buildBody({ path: "", spec: null, error: t("pickScript") });
  }

  return () => {
    disposed = true;
    aiPanel?.close();
    if (tickTimer !== null) window.clearInterval(tickTimer);
    for (const fn of cleanups) fn();
  };
}

/** 复制完整输出到剪贴板 */
export function copyRunLog(runner: ScriptRunner, key: string): void {
  const s = runner.state(key);
  const text = [...s.lines.map((l) => l.text), s.error].filter(Boolean).join("\n");
  void navigator.clipboard.writeText(text);
}
