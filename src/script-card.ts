import { App, FuzzySuggestModal, Notice, setIcon } from "obsidian";
import { t } from "./i18n";
import { BoardElement } from "./types";
import {
  RunState,
  ScriptEntry,
  ScriptInput,
  ScriptRegistry,
  ScriptRunner,
  ScriptSpec,
  ScriptValue,
  canRunScripts,
  initialValue,
  pickSystemPaths,
  scriptsDir,
  validateValues,
} from "./scripts";

export interface ScriptServices {
  registry: ScriptRegistry;
  runner: ScriptRunner;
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
  // 指针下有可滚动区域(卡片内容区/输出区/多行输入)时,滚轮滚动它而不是缩放画布;
  // Ctrl/⌘+滚轮仍缩放
  body.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) return;
      for (let n = e.target as HTMLElement | null; n && n !== node; n = n.parentElement) {
        if (n.scrollHeight <= n.clientHeight + 1) continue;
        const oy = getComputedStyle(n).overflowY;
        if (oy === "auto" || oy === "scroll") {
          e.stopPropagation();
          return;
        }
      }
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
        input.addEventListener("input", () =>
          setValue(inp.id, inp.type === "number" && input.value !== "" ? Number(input.value) : input.value)
        );
        break;
      }
      case "textarea": {
        const ta = row.createEl("textarea", { attr: { rows: "3", placeholder: inp.placeholder ?? "" } });
        ta.value = String(cur);
        ta.addEventListener("input", () => setValue(inp.id, ta.value));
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
        const multiple = inp.type === "file" && inp.multiple === true;
        const wrap = row.createDiv({ cls: "ghub-script-path" });
        const field = multiple
          ? wrap.createEl("textarea", { attr: { rows: "2", placeholder: inp.placeholder ?? t("scriptFilesPlaceholder") } })
          : wrap.createEl("input", { attr: { type: "text", placeholder: inp.placeholder ?? t("scriptFilePlaceholder") } });
        field.value = Array.isArray(cur) ? cur.join("\n") : String(cur);
        const commit = () =>
          setValue(
            inp.id,
            multiple ? field.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : field.value
          );
        field.addEventListener("input", commit);
        const browse = wrap.createEl("button", {
          cls: "ghub-script-browse",
          attr: { "aria-label": t("scriptBrowse"), title: t("scriptBrowse"), type: "button" },
        });
        setIcon(browse, inp.type === "folder" ? "folder-open" : "file-search");
        browse.disabled = !runnable;
        browse.addEventListener("click", () => {
          void pickSystemPaths({
            folder: inp.type === "folder",
            multiple,
            extensions: inp.extensions,
          }).then((paths) => {
            if (!paths.length) return;
            field.value = multiple
              ? [...field.value.split(/\r?\n/).filter((s) => s.trim()), ...paths].join("\n")
              : paths[0];
            commit();
          });
        });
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
