import { GalleryStore } from "./store";
import { Importer } from "./importer";
import { GalleryItem, GenMeta, LayoutPos } from "./types";
import { ScriptOutputHandler, ScriptOutputRequest, ScriptRunContext } from "./scripts";

/** 与画布 canvas.ts 的默认卡片尺寸保持一致 */
const CARD_W = 320;
const FLAT_W = 240;
const GAP = 24;
/** 脚本卡片与第一列结果之间的距离 */
const OFFSET_X = 48;
/** 一列最多叠放的高度(超出换到右侧新列) */
const MIN_COLUMN_H = 900;

interface Cursor {
  x: number;
  y: number;
  top: number;
  colW: number;
  colH: number;
}

/** 条目在画布上的初始尺寸(与 canvas.addItems 的规则一致) */
function initialSize(it: GalleryItem): { w: number; h: number; fixedH: number | null } {
  const flat = it.type === "audio" || it.type === "note" || (it.type === "link" && !it.coverUrl);
  if (flat) {
    const h = it.type === "audio" ? 96 : it.type === "note" ? 140 : 56;
    return { w: FLAT_W, h, fixedH: h };
  }
  const ratio = it.type === "link" ? 9 / 16 : it.w && it.h ? it.h / it.w : 0.75;
  return { w: CARD_W, h: CARD_W * ratio, fixedH: null };
}

const GEN_STRING_KEYS = ["prompt", "negativePrompt", "model", "seed", "sampler", "size"] as const;
const GEN_NUMBER_KEYS = ["steps", "cfg"] as const;

/** 脚本给的 gen 字段 → GenMeta 补丁;未知字段归入 extra */
function toGen(raw: Record<string, unknown> | undefined): Partial<GenMeta> | undefined {
  if (!raw) return undefined;
  const gen: Partial<GenMeta> = {};
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if ((GEN_STRING_KEYS as readonly string[]).includes(k)) {
      (gen as Record<string, unknown>)[k] = v === null || v === undefined ? "" : String(v);
    } else if ((GEN_NUMBER_KEYS as readonly string[]).includes(k)) {
      const n = Number(v);
      (gen as Record<string, unknown>)[k] = v === null || v === "" || !isFinite(n) ? null : n;
    } else if (k === "extra" && v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(extra, v);
    } else {
      extra[k] = v;
    }
  }
  if (Object.keys(extra).length) gen.extra = extra;
  return gen;
}

/**
 * 脚本结果文件的导入与排布:
 * 文件入库后放到产出它的脚本卡片右侧,同一次运行的结果自上而下依次排列,
 * 一列放满后换到右侧新列;每次运行开始时避开已有内容另起一列。
 */
export function createOutputHandler(store: GalleryStore, importer: Importer): ScriptOutputHandler {
  const cursors = new Map<string, { runId: number; cursor: Cursor | null }>();

  const boardRects = (boardId: string) => {
    const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
    for (const it of store.itemsOnBoard(boardId)) {
      const p = it.layouts[boardId];
      const size = initialSize(it);
      const w = p.w || size.w;
      rects.push({ x: p.x, y: p.y, w, h: p.h ?? w * (size.h / size.w) });
    }
    for (const el of store.boardElements(boardId)) {
      // 画框是底板,与结果重叠无妨
      if (el.kind === "frame") continue;
      rects.push({ x: el.x, y: el.y, w: el.w, h: el.h || 400 });
    }
    return rects;
  };

  /** 从脚本卡片右侧开始,找第一处不与已有内容重叠的列位置 */
  const freeColumnX = (boardId: string, startX: number, top: number, h: number): number => {
    const rects = boardRects(boardId);
    let x = startX;
    for (let guard = 0; guard < 200; guard++) {
      const hit = rects.filter(
        (r) => r.x < x + CARD_W && r.x + r.w > x && r.y < top + h && r.y + r.h > top
      );
      if (!hit.length) return x;
      x = Math.max(...hit.map((r) => r.x + r.w)) + GAP;
    }
    return x;
  };

  const place = (ctx: ScriptRunContext, item: GalleryItem): void => {
    const el = store.boardElements(ctx.boardId).find((e) => e.id === ctx.elId);
    if (!el) return; // 卡片已删除:只入库,不放画布
    let slot = cursors.get(ctx.key);
    if (!slot || slot.runId !== ctx.runId) {
      slot = { runId: ctx.runId, cursor: null };
      cursors.set(ctx.key, slot);
    }
    const size = initialSize(item);
    const columnLimit = Math.max(MIN_COLUMN_H, el.h || 0);
    let c = slot.cursor;
    if (!c) {
      const x = freeColumnX(ctx.boardId, el.x + el.w + OFFSET_X, el.y, size.h);
      c = { x, y: el.y, top: el.y, colW: 0, colH: 0 };
    } else if (c.colH > 0 && c.colH + size.h > columnLimit) {
      const x = freeColumnX(ctx.boardId, c.x + c.colW + GAP, c.top, size.h);
      c = { x, y: c.top, top: c.top, colW: 0, colH: 0 };
    }
    const maxZ = Math.max(0, ...store.itemsOnBoard(ctx.boardId).map((x) => x.layouts[ctx.boardId]?.z ?? 0));
    const pos: LayoutPos = { x: c.x, y: c.y, w: size.w, h: size.fixedH, z: maxZ + 1 };
    item.layouts[ctx.boardId] = pos;
    c.y += size.h + GAP;
    c.colH += size.h + GAP;
    c.colW = Math.max(c.colW, size.w);
    slot.cursor = c;
  };

  return async (ctx: ScriptRunContext, req: ScriptOutputRequest): Promise<string> => {
    const { item, created } = await importer.importPath(
      req.path,
      {
        title: req.title,
        note: req.note,
        tags: req.tags,
        source: req.source,
        rating: req.rating,
        gen: toGen(req.gen),
      },
      // 新条目在入库前写好布局:入库只触发一次画布刷新
      (fresh) => place(ctx, fresh)
    );
    // 已在库中的文件:不在这块画布上时补放一份
    if (!created && !item.layouts[ctx.boardId]) {
      const copy = { ...item, layouts: { ...item.layouts } };
      place(ctx, copy);
      const pos = copy.layouts[ctx.boardId];
      if (pos) store.setLayout(item.id, ctx.boardId, pos);
    }
    return item.title || item.fileName || req.path;
  };
}
