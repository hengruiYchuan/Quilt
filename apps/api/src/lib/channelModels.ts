import { L, type ChannelModelDto } from '@quilt/core';
import { problems } from './errors.ts';

// 拉取端点模型列表（API-CORE-056 / REQ-CORE-013 v1.67）：服务端代发，密钥只进上游请求头，
// 不进响应、错误文案与日志。上游总超时约 10 s。
export type ChannelModelsKind = 'openai' | 'anthropic';
export const CHANNEL_MODELS_TIMEOUT_MS = 10_000;
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_PAGES = 100;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** 端点 → 模型列表 URL：OpenAI 兼容基址已含版本段（如 /v1），去尾斜杠后拼 /models；Anthropic 端点缺省补 /v1，末尾已有 /v1 不再重复 */
export function channelModelsUrl(kind: ChannelModelsKind, endpoint: string): string {
  const u = new URL(endpoint.trim().replace(/\/+$/, ''));
  const path = u.pathname.replace(/\/+$/, '');
  u.pathname = kind === 'openai'
    ? `${path}/models`
    : /\/v1$/.test(path) ? `${path}/models` : `${path}/v1/models`;
  return u.toString();
}

type ModelsPage = { items: unknown[]; hasMore: boolean; lastId?: string };
/** 兼容 `{ data: [...] }`、`{ models: [...] }` 与纯数组；翻页字段取 Anthropic 的 has_more / last_id */
export function parseChannelModelsPage(raw: unknown): ModelsPage {
  let items: unknown[] | null = null;
  if (Array.isArray(raw)) items = raw;
  else if (isObj(raw)) {
    if (Array.isArray(raw.data)) items = raw.data;
    else if (Array.isArray(raw.models)) items = raw.models;
  }
  if (!items) throw problems.channelModelsFailed(L('端点返回的模型列表格式无法识别', 'The endpoint returned an unrecognized model list format'));
  return { items, hasMore: isObj(raw) && raw.has_more === true, lastId: isObj(raw) ? text(raw.last_id) : undefined };
}

/** 条目为对象或字符串都认；snake_case 与 camelCase 字段都认；按 id 去重保序 */
export function normalizeChannelModels(items: unknown[]): ChannelModelDto[] {
  const out: ChannelModelDto[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let id: string | undefined;
    let displayName: string | undefined;
    let ownedBy: string | undefined;
    let contextLength: number | undefined;
    let maxOutputTokens: number | undefined;
    if (typeof item === 'string') id = text(item);
    else if (isObj(item)) {
      id = text(item.id) ?? text(item.name);
      displayName = text(item.display_name) ?? text(item.displayName);
      ownedBy = text(item.owned_by) ?? text(item.ownedBy);
      contextLength = num(item.context_length) ?? num(item.contextLength);
      maxOutputTokens = num(item.max_output_tokens) ?? num(item.maxOutputTokens);
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const m: ChannelModelDto = { id };
    if (displayName) m.displayName = displayName;
    if (ownedBy) m.ownedBy = ownedBy;
    if (contextLength !== undefined) m.contextLength = contextLength;
    if (maxOutputTokens !== undefined) m.maxOutputTokens = maxOutputTokens;
    out.push(m);
  }
  return out;
}

const redact = (s: string, secret: string): string => {
  if (!secret) return s;
  let out = s.split(secret).join('***');
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) out = out.split(escaped).join('***');
  return out;
};

function upstreamMessage(body: string): string | undefined {
  try {
    const j = JSON.parse(body) as unknown;
    if (isObj(j)) {
      const err = j.error;
      if (isObj(err)) return text(typeof err.message === 'string' ? err.message : undefined);
      if (typeof err === 'string') return text(err);
      if (typeof j.message === 'string') return text(j.message);
      if (typeof j.detail === 'string') return text(j.detail);
    }
  } catch { /* 不是 JSON，按纯文本截取 */ }
  return text(body.replace(/\s+/g, ' '))?.slice(0, 200);
}

export async function fetchChannelModels(
  input: { kind: ChannelModelsKind; endpoint: string; apiKey: string },
  opts: { timeoutMs?: number } = {},
): Promise<ChannelModelDto[]> {
  const timeoutMs = opts.timeoutMs ?? CHANNEL_MODELS_TIMEOUT_MS;
  const seconds = timeoutMs / 1000;
  let url: string;
  try { url = channelModelsUrl(input.kind, input.endpoint); }
  catch { throw problems.channelModelsFailed(L('端点地址不合法，无法拉取模型列表', 'The endpoint URL is invalid; cannot fetch the model list')); }
  const headers: Record<string, string> = input.kind === 'openai'
    ? { accept: 'application/json', authorization: `Bearer ${input.apiKey}` }
    : { accept: 'application/json', 'x-api-key': input.apiKey, 'anthropic-version': ANTHROPIC_VERSION };
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = (e: unknown) => signal.aborted || (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError';
  const timeoutProblem = () => problems.channelModelsFailed(L(`请求端点超时（${seconds} 秒）没有响应`, `The endpoint did not respond within ${seconds}s`));

  const models: ChannelModelDto[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    if (seenUrls.has(url)) break;
    seenUrls.add(url);

    let res: Response;
    try {
      res = await fetch(url, { method: 'GET', headers, signal, redirect: 'follow' });
    } catch (e) {
      if (timedOut(e)) throw timeoutProblem();
      const reason = redact(String((e as Error).message ?? e), input.apiKey).replace(/\s+/g, ' ').slice(0, 200);
      throw problems.channelModelsFailed(L(`连不上端点：${reason}`, `Could not reach the endpoint: ${reason}`));
    }

    if (!res.ok) {
      const rawBody = redact((await res.text().catch(() => '')).slice(0, 2000), input.apiKey);
      const msg = upstreamMessage(rawBody);
      const safeMsg = msg ? redact(msg, input.apiKey) : undefined;
      const zhSuffix = safeMsg ? `：${safeMsg}` : '';
      const enSuffix = safeMsg ? `: ${safeMsg}` : '';
      const [zh, en] = res.status === 401 || res.status === 403
        ? [`鉴权失败（HTTP ${res.status}）${zhSuffix}`, `Authentication failed (HTTP ${res.status})${enSuffix}`]
        : res.status === 404 || res.status === 405
          ? [`端点不支持 /models（HTTP ${res.status}）${zhSuffix}`, `The endpoint does not support /models (HTTP ${res.status})${enSuffix}`]
          : [`拉取模型列表失败（HTTP ${res.status}）${zhSuffix}`, `Fetching the model list failed (HTTP ${res.status})${enSuffix}`];
      throw problems.channelModelsFailed(L(zh, en));
    }

    let rawText: string;
    try { rawText = await res.text(); }
    catch (e) {
      if (timedOut(e)) throw timeoutProblem();
      throw problems.channelModelsFailed(L('读取端点响应失败', 'Failed to read the endpoint response'));
    }
    let json: unknown;
    try { json = JSON.parse(rawText); }
    catch { throw problems.channelModelsFailed(L(`端点返回的不是 JSON（HTTP ${res.status}）`, `The endpoint did not return JSON (HTTP ${res.status})`)); }

    const parsed = parseChannelModelsPage(json);
    for (const m of normalizeChannelModels(parsed.items)) {
      if (seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      models.push(m);
    }
    if (input.kind === 'anthropic' && parsed.hasMore && parsed.lastId) {
      const next = new URL(url);
      next.searchParams.set('after_id', parsed.lastId);
      const nextUrl = next.toString();
      if (nextUrl === url || seenUrls.has(nextUrl)) break;
      url = nextUrl;
      continue;
    }
    break;
  }
  return models;
}
