import { requestUrl, RequestUrlResponse } from "obsidian";
import { t } from "./i18n";
import { AiProvider } from "./types";

/**
 * AI 接口客户端:Anthropic Messages、OpenAI Responses、OpenAI Chat Completions 三种协议。
 *
 * 统一用 Obsidian 的 requestUrl 发请求:不受 CORS 限制,桌面端和移动端都能用。
 * requestUrl 不能边收边读,也不能真正中断请求,取消只是丢弃结果(服务端仍会跑完)。
 * 流式请求(stream: true)同样等连接关闭后拿到完整的 SSE 文本,再一次性解析。
 */

export interface AiConfig {
  provider: AiProvider;
  /** 空 = 该协议的官方地址 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 以流式(SSE)请求;部分服务只支持流式接口 */
  stream: boolean;
}

export interface AiImage {
  /** 如 image/png */
  mediaType: string;
  /** base64,不含 data: 前缀 */
  data: string;
}

/** 用户消息由文字段和图片按顺序组成 */
export type AiPart = { type: "text"; text: string } | { type: "image"; image: AiImage };

export interface AiCompletion {
  system: string;
  parts: AiPart[];
}

export interface AiModel {
  id: string;
  /** 服务端给的显示名(Anthropic 有,OpenAI 没有) */
  name?: string;
}

export const DEFAULT_BASE_URLS: Record<AiProvider, string> = {
  anthropic: "https://api.anthropic.com",
  "openai-responses": "https://api.openai.com/v1",
  "openai-chat": "https://api.openai.com/v1",
};

const ANTHROPIC_VERSION = "2023-06-01";
/** 输出上限:新模型思考也计入,留足余量,避免文案被截断 */
const MAX_OUTPUT_TOKENS = 16000;

export class AiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "AiError";
  }
}

// ================= 地址与请求头 =================

/**
 * 规范化 base_url。Anthropic 惯例不带 /v1(路径里自己补),OpenAI 惯例带 /v1;
 * 用户按另一种习惯填了也能用。
 */
function endpoint(cfg: AiConfig, path: string): string {
  let base = (cfg.baseUrl.trim() || DEFAULT_BASE_URLS[cfg.provider]).replace(/\/+$/, "");
  if (cfg.provider === "anthropic") {
    if (!/\/v1$/.test(base)) base += "/v1";
  }
  return `${base}/${path}`;
}

function headers(cfg: AiConfig): Record<string, string> {
  if (cfg.provider === "anthropic") {
    return { "x-api-key": cfg.apiKey, "anthropic-version": ANTHROPIC_VERSION };
  }
  return { Authorization: `Bearer ${cfg.apiKey}` };
}

function checkUrl(cfg: AiConfig): void {
  const base = cfg.baseUrl.trim();
  if (base && !/^https?:\/\/[^\s/]+/i.test(base)) throw new AiError(t("aiBadBaseUrl", { url: base }));
}

/** 从错误响应里取出服务端的说明(兼容两家的错误格式) */
function errorDetail(res: RequestUrlResponse): string {
  let body: unknown;
  try {
    body = res.json;
  } catch {
    body = undefined;
  }
  const err = isObj(body) ? body.error : undefined;
  const msg =
    (isObj(err) && typeof err.message === "string" && err.message) ||
    (typeof err === "string" && err) ||
    (isObj(body) && typeof body.message === "string" && body.message) ||
    "";
  if (msg) return msg;
  let text = "";
  try {
    text = res.text;
  } catch {
    /* 无正文 */
  }
  return text.trim().slice(0, 300);
}

async function send(
  cfg: AiConfig,
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<RequestUrlResponse> {
  checkUrl(cfg);
  const url = endpoint(cfg, path);
  let res: RequestUrlResponse;
  try {
    res = await requestUrl({
      url,
      method,
      headers: headers(cfg),
      contentType: body === undefined ? undefined : "application/json",
      body: body === undefined ? undefined : JSON.stringify(body),
      throw: false,
    });
  } catch (e) {
    throw new AiError(t("aiNetworkError", { url, msg: (e as Error).message || String(e) }));
  }
  if (res.status >= 400) {
    const detail = errorDetail(res);
    const key =
      res.status === 401 || res.status === 403
        ? "aiHttpAuth"
        : res.status === 404
          ? "aiHttpNotFound"
          : res.status === 429
            ? "aiHttpRateLimit"
            : "aiHttpError";
    throw new AiError(t(key, { status: res.status, msg: detail || "-", url }), res.status);
  }
  return res;
}

function readJson(res: RequestUrlResponse): unknown {
  try {
    return res.json as unknown;
  } catch {
    throw new AiError(t("aiBadResponse", { msg: res.text.trim().slice(0, 200) }));
  }
}

// ================= 模型列表 =================

export async function listModels(cfg: AiConfig): Promise<AiModel[]> {
  const path = cfg.provider === "anthropic" ? "models?limit=1000" : "models";
  const body = readJson(await send(cfg, "GET", path));
  const data = isObj(body) && Array.isArray(body.data) ? body.data : null;
  if (!data) throw new AiError(t("aiBadResponse", { msg: JSON.stringify(body).slice(0, 200) }));
  const models: AiModel[] = [];
  for (const m of data) {
    if (!isObj(m) || typeof m.id !== "string" || !m.id) continue;
    const name = typeof m.display_name === "string" && m.display_name !== m.id ? m.display_name : undefined;
    models.push({ id: m.id, name });
  }
  // Anthropic 按发布时间倒序返回,保持原序;OpenAI 无固定顺序,按名称排
  if (cfg.provider !== "anthropic") models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

// ================= 生成 =================

function dataUrl(img: AiImage): string {
  return `data:${img.mediaType};base64,${img.data}`;
}

function anthropicBody(cfg: AiConfig, req: AiCompletion, maxTokens: number): unknown {
  const content = req.parts.map((p) =>
    p.type === "text"
      ? { type: "text", text: p.text }
      : { type: "image", source: { type: "base64", media_type: p.image.mediaType, data: p.image.data } }
  );
  return {
    model: cfg.model,
    max_tokens: maxTokens,
    ...(req.system ? { system: req.system } : {}),
    messages: [{ role: "user", content }],
    ...(cfg.stream ? { stream: true } : {}),
  };
}

function responsesBody(cfg: AiConfig, req: AiCompletion, maxTokens?: number): unknown {
  const content = req.parts.map((p) =>
    p.type === "text" ? { type: "input_text", text: p.text } : { type: "input_image", image_url: dataUrl(p.image) }
  );
  return {
    model: cfg.model,
    ...(req.system ? { instructions: req.system } : {}),
    input: [{ role: "user", content }],
    ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
    store: false,
    ...(cfg.stream ? { stream: true } : {}),
  };
}

function chatBody(cfg: AiConfig, req: AiCompletion): unknown {
  const hasImage = req.parts.some((p) => p.type === "image");
  // 没有图片时用纯字符串:部分兼容服务不接受数组形式的 content
  const content = hasImage
    ? req.parts.map((p) =>
        p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: dataUrl(p.image) } }
      )
    : req.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n\n");
  const messages: unknown[] = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  messages.push({ role: "user", content });
  return { model: cfg.model, messages, ...(cfg.stream ? { stream: true } : {}) };
}

interface Parsed {
  text: string;
  /** 输出被长度上限截断 */
  truncated: boolean;
  /** 模型拒绝或被内容审核拦下时的说明 */
  refusal: string | null;
}

function parseAnthropic(body: unknown): Parsed {
  if (!isObj(body) || !Array.isArray(body.content)) throw badShape(body);
  const text = body.content
    .filter((b): b is Record<string, unknown> => isObj(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
  const details = isObj(body.stop_details) ? body.stop_details : null;
  return {
    text,
    truncated: body.stop_reason === "max_tokens",
    refusal:
      body.stop_reason === "refusal"
        ? (details && typeof details.explanation === "string" && details.explanation) || "refusal"
        : null,
  };
}

function parseResponses(body: unknown): Parsed {
  if (!isObj(body)) throw badShape(body);
  let text = "";
  let refusal: string | null = null;
  for (const item of Array.isArray(body.output) ? body.output : []) {
    if (!isObj(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const c of item.content) {
      if (!isObj(c)) continue;
      if (c.type === "output_text" && typeof c.text === "string") text += c.text;
      if (c.type === "refusal" && typeof c.refusal === "string") refusal = c.refusal;
    }
  }
  // 部分兼容服务只给顶层 output_text
  if (!text && typeof body.output_text === "string") text = body.output_text;
  if (!text && !refusal && !Array.isArray(body.output)) throw badShape(body);
  const reason = isObj(body.incomplete_details) ? body.incomplete_details.reason : undefined;
  return {
    text,
    truncated: body.status === "incomplete" && reason === "max_output_tokens",
    refusal: refusal ?? (reason === "content_filter" ? "content_filter" : null),
  };
}

function parseChat(body: unknown): Parsed {
  const choice = isObj(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
  const msg = isObj(choice) ? choice.message : undefined;
  if (!isObj(choice) || !isObj(msg)) throw badShape(body);
  let text = "";
  if (typeof msg.content === "string") text = msg.content;
  else if (Array.isArray(msg.content)) {
    text = msg.content
      .map((c) => (isObj(c) && typeof c.text === "string" ? c.text : ""))
      .join("");
  }
  const refusal =
    typeof msg.refusal === "string" && msg.refusal
      ? msg.refusal
      : choice.finish_reason === "content_filter"
        ? "content_filter"
        : null;
  return { text, truncated: choice.finish_reason === "length", refusal };
}

function badShape(body: unknown): AiError {
  return new AiError(t("aiBadResponse", { msg: JSON.stringify(body).slice(0, 200) }));
}

async function generate(cfg: AiConfig, req: AiCompletion, maxTokens: number): Promise<Parsed> {
  if (!cfg.model.trim()) throw new AiError(t("aiNoModel"));
  const [path, body] =
    cfg.provider === "anthropic"
      ? ["messages", anthropicBody(cfg, req, maxTokens)]
      : cfg.provider === "openai-responses"
        ? ["responses", responsesBody(cfg, req, maxTokens)]
        : ["chat/completions", chatBody(cfg, req)];
  const res = await send(cfg, "POST", path, body);
  const text = res.text;
  if (isEventStream(text)) {
    const events = parseSse(text);
    switch (cfg.provider) {
      case "anthropic":
        return streamAnthropic(events);
      case "openai-responses":
        return streamResponses(events);
      case "openai-chat":
        return streamChat(events);
    }
  }
  const json = readJson(res);
  switch (cfg.provider) {
    case "anthropic":
      return parseAnthropic(json);
    case "openai-responses":
      return parseResponses(json);
    case "openai-chat":
      return parseChat(json);
  }
}

// ================= 流式(SSE)响应 =================

interface SseEvent {
  event: string;
  data: string;
}

/** JSON 正文以 { 开头;SSE 以字段名或注释行开头 */
function isEventStream(text: string): boolean {
  return /^\s*(?:(?:event|data|id|retry)\s*:|:)/.test(text);
}

/** 按 SSE 规范拆事件:空行分隔,多行 data 用换行拼接,忽略注释行 */
function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  let event = "";
  let data: string[] = [];
  const flush = () => {
    if (data.length) events.push({ event, data: data.join("\n") });
    event = "";
    data = [];
  };
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const i = line.indexOf(":");
    const field = i < 0 ? line : line.slice(0, i);
    let value = i < 0 ? "" : line.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  flush();
  return events;
}

function eventJson(e: SseEvent): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(e.data);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** 流里的错误事件(如服务过载)会在 HTTP 200 之后才出现 */
function streamError(err: unknown): AiError {
  const msg =
    (isObj(err) && typeof err.message === "string" && err.message) ||
    (typeof err === "string" && err) ||
    JSON.stringify(err).slice(0, 200);
  return new AiError(t("aiStreamError", { msg }));
}

function streamAnthropic(events: SseEvent[]): Parsed {
  let text = "";
  let stop: unknown;
  let details: Record<string, unknown> | null = null;
  let done = false;
  for (const e of events) {
    const d = eventJson(e);
    if (!d) continue;
    const type = typeof d.type === "string" ? d.type : e.event;
    if (type === "error") throw streamError(d.error);
    const delta = isObj(d.delta) ? d.delta : null;
    if (type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
      text += delta.text;
    } else if (type === "message_delta" && delta) {
      if (delta.stop_reason) stop = delta.stop_reason;
      const sd = isObj(delta.stop_details) ? delta.stop_details : isObj(d.stop_details) ? d.stop_details : null;
      if (sd) details = sd;
    } else if (type === "message_stop") {
      done = true;
    }
  }
  if (!done && stop === undefined) throw new AiError(t("aiStreamIncomplete"));
  return {
    text,
    truncated: stop === "max_tokens",
    refusal:
      stop === "refusal"
        ? (details && typeof details.explanation === "string" && details.explanation) || "refusal"
        : null,
  };
}

function streamResponses(events: SseEvent[]): Parsed {
  let text = "";
  let refusal = "";
  let final: Record<string, unknown> | null = null;
  for (const e of events) {
    const d = eventJson(e);
    if (!d) continue;
    const type = typeof d.type === "string" ? d.type : e.event;
    if (type === "error") throw streamError(isObj(d.error) ? d.error : d);
    if (type === "response.output_text.delta" && typeof d.delta === "string") text += d.delta;
    else if (type === "response.refusal.delta" && typeof d.delta === "string") refusal += d.delta;
    else if (
      (type === "response.completed" || type === "response.incomplete" || type === "response.failed") &&
      isObj(d.response)
    ) {
      final = d.response;
    }
  }
  if (!final) throw new AiError(t("aiStreamIncomplete"));
  if (final.status === "failed") throw streamError(final.error ?? "failed");
  // 终态事件里一般带完整输出;兼容服务可能省略,那就用累积的增量
  let full: Parsed | null = null;
  try {
    full = parseResponses(final);
  } catch {
    full = null;
  }
  const reason = isObj(final.incomplete_details) ? final.incomplete_details.reason : undefined;
  return {
    text: full?.text || text,
    truncated: final.status === "incomplete" && reason === "max_output_tokens",
    refusal: full?.refusal ?? (refusal || (reason === "content_filter" ? "content_filter" : null)),
  };
}

function streamChat(events: SseEvent[]): Parsed {
  let text = "";
  let refusal = "";
  let finish: unknown;
  let done = false;
  for (const e of events) {
    if (e.data.trim() === "[DONE]") {
      done = true;
      continue;
    }
    const d = eventJson(e);
    if (!d) continue;
    if (d.error) throw streamError(d.error);
    const choice = Array.isArray(d.choices) ? d.choices[0] : undefined;
    if (!isObj(choice)) continue;
    const delta = isObj(choice.delta) ? choice.delta : null;
    if (delta && typeof delta.content === "string") text += delta.content;
    if (delta && typeof delta.refusal === "string") refusal += delta.refusal;
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  if (!done && finish === undefined) throw new AiError(t("aiStreamIncomplete"));
  return {
    text,
    truncated: finish === "length",
    refusal: refusal || (finish === "content_filter" ? "content_filter" : null),
  };
}

/** 生成一次;截断、拒绝、空回复都算失败,避免把半截文案当结果 */
export async function complete(cfg: AiConfig, req: AiCompletion): Promise<string> {
  const r = await generate(cfg, req, MAX_OUTPUT_TOKENS);
  if (r.refusal) throw new AiError(t("aiRefused", { msg: r.refusal }));
  if (r.truncated) throw new AiError(t("aiTruncated"));
  if (!r.text.trim()) throw new AiError(t("aiEmpty"));
  return r.text;
}

/**
 * 测试连接:向所选模型发一条很短的消息,同时验证地址、密钥、协议和模型。
 * 只要服务端正常返回就算通过(推理模型可能把很小的输出额度用在思考上,不要求有文字)。
 */
export async function testConnection(cfg: AiConfig): Promise<string> {
  const r = await generate(
    cfg,
    { system: "", parts: [{ type: "text", text: "Reply with the single word: OK" }] },
    256
  );
  return r.text.trim().slice(0, 40);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
