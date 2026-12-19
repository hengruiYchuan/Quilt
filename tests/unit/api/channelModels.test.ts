import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchChannelModelsSchema, type ChannelModelDto } from '@quilt/core';
import { channelModelsUrl, fetchChannelModels, normalizeChannelModels, parseChannelModelsPage } from '../../../apps/api/src/lib/channelModels.ts';
import { findDuplicateChannel, sameChannelSecret } from '../../../apps/api/src/lib/channelDedup.ts';
import { Problem, problems } from '../../../apps/api/src/lib/errors.ts';

// v1.67 模型拉取与重复通道判定：URL 拼接、返回容错解析、翻页、错误映射与密钥不外泄、schema、重复判定

const listen = async (handler: http.RequestListener): Promise<{ server: http.Server; base: string; close: () => Promise<void> }> => {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    server,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
};

test('channelModelsUrl：OpenAI 兼容去尾斜杠拼 /models；Anthropic 缺省补 /v1、已有 /v1 不重复', () => {
  assert.equal(channelModelsUrl('openai', 'http://127.0.0.1:3425/v1/'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(channelModelsUrl('openai', 'https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/models');
  assert.equal(channelModelsUrl('anthropic', 'https://api.anthropic.com'), 'https://api.anthropic.com/v1/models');
  assert.equal(channelModelsUrl('anthropic', 'https://api.anthropic.com/'), 'https://api.anthropic.com/v1/models');
  assert.equal(channelModelsUrl('anthropic', 'http://127.0.0.1:3425'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(channelModelsUrl('anthropic', 'http://127.0.0.1:3425/v1'), 'http://127.0.0.1:3425/v1/models');
});

test('parseChannelModelsPage / normalizeChannelModels：三种返回形状、对象与字符串条目、去重保序、拼写别名', () => {
  const page = parseChannelModelsPage({ data: [{ id: 'a', display_name: 'A', owned_by: 'x', context_length: 128000, max_output_tokens: 8192 }] });
  assert.equal(page.hasMore, false);
  assert.deepEqual(normalizeChannelModels(page.items), [{ id: 'a', displayName: 'A', ownedBy: 'x', contextLength: 128000, maxOutputTokens: 8192 }]);

  const wrapped = parseChannelModelsPage({ models: ['m1', { id: 'm2', displayName: 'M2', contextLength: 32000 }], has_more: true, last_id: 'm2' });
  assert.equal(wrapped.hasMore, true);
  assert.equal(wrapped.lastId, 'm2');
  assert.deepEqual(normalizeChannelModels(wrapped.items), [{ id: 'm1' }, { id: 'm2', displayName: 'M2', contextLength: 32000 }]);

  const plain = parseChannelModelsPage(['s1', 's1', { id: 's2', name: 'ignored-as-display' }, { name: 'n3' }, { id: '' }, 42, null]);
  assert.deepEqual(normalizeChannelModels(plain.items), [{ id: 's1' }, { id: 's2' }, { id: 'n3' }]);
  const onlyString = normalizeChannelModels(['x'])[0];
  assert.deepEqual(Object.keys(onlyString), ['id'], '没有的可选字段不该出现');

  assert.throws(() => parseChannelModelsPage({ nothing: true }), (e: unknown) => e instanceof Problem && e.status === 502 && e.type === '/errors/channel-models-failed');
});

test('fetchChannelModels：OpenAI 带头 GET /v1/models，返回模型元数据且不含密钥', async () => {
  const secret = 'sk-test-secret-0001';
  let seen: { auth?: string; url?: string } = {};
  const srv = await listen((req, res) => {
    seen = { auth: req.headers.authorization, url: req.url };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'aigo0-claude/claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', owned_by: 'aigo0', context_length: 200000, max_output_tokens: 64000 }] }));
  });
  try {
    const models = await fetchChannelModels({ kind: 'openai', endpoint: `${srv.base}/v1/`, apiKey: secret });
    assert.equal(seen.url, '/v1/models');
    assert.equal(seen.auth, `Bearer ${secret}`);
    assert.deepEqual(models, [{ id: 'aigo0-claude/claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', ownedBy: 'aigo0', contextLength: 200000, maxOutputTokens: 64000 }]);
    assert.ok(!JSON.stringify(models).includes(secret), '响应模型数据里不该有密钥');
  } finally { await srv.close(); }
});

test('fetchChannelModels：Anthropic 带 x-api-key 与 anthropic-version，按 after_id 翻页合并去重', async () => {
  const requests: { url?: string; key?: string | string[]; ver?: string | string[] }[] = [];
  const secret = 'sk-ant-secret-0002';
  const srv = await listen((req, res) => {
    requests.push({ url: req.url, key: req.headers['x-api-key'], ver: req.headers['anthropic-version'] });
    res.setHeader('content-type', 'application/json');
    if (!req.url?.includes('after_id=')) {
      res.end(JSON.stringify({ data: [{ id: 'a', display_name: 'A' }], has_more: true, last_id: 'a' }));
    } else {
      res.end(JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }, { id: 'c', display_name: 'C' }], has_more: false, last_id: 'c' }));
    }
  });
  try {
    const models = await fetchChannelModels({ kind: 'anthropic', endpoint: srv.base, apiKey: secret });
    assert.deepEqual(models, [{ id: 'a', displayName: 'A' }, { id: 'b' }, { id: 'c', displayName: 'C' }]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, '/v1/models');
    assert.ok(requests[1].url?.includes('after_id=a'), `第二次请求应带 after_id：${requests[1].url}`);
    assert.equal(requests[0].key, secret);
    assert.equal(requests[0].ver, '2023-06-01');
  } finally { await srv.close(); }
});

test('fetchChannelModels：鉴权失败 / 不支持 / 非 JSON / 超时 / 连不上都回 502 且错误文案不带密钥', async () => {
  const secret = 'sk-echoed-secret-0003';
  let mode: 'auth' | 'notfound' | 'html' = 'auth';
  const srv = await listen((req, res) => {
    req.resume();
    if (mode === 'auth') { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `invalid api key ${secret}` } })); return; }
    if (mode === 'notfound') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'no route' } })); return; }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>nope</html>');
  });
  const assertFailed = async (fn: () => Promise<unknown>, re: RegExp) => {
    await assert.rejects(fn(), (e: unknown) => {
      if (!(e instanceof Problem) || e.status !== 502 || e.type !== '/errors/channel-models-failed') return false;
      const body = JSON.stringify({ zh: e.body('zh'), en: e.body('en') });
      assert.ok(!body.includes(secret), `错误响应泄漏了密钥：${body}`);
      for (const loc of ['zh', 'en'] as const) assert.match(String((e.body(loc) as { title?: string }).title), re);
      return true;
    });
  };
  try {
    await assertFailed(() => fetchChannelModels({ kind: 'openai', endpoint: `${srv.base}/v1`, apiKey: secret }), /鉴权失败|Authentication failed/);
    mode = 'notfound';
    await assertFailed(() => fetchChannelModels({ kind: 'openai', endpoint: `${srv.base}/v1`, apiKey: secret }), /不支持 \/models|does not support \/models/);
    mode = 'html';
    await assertFailed(() => fetchChannelModels({ kind: 'openai', endpoint: `${srv.base}/v1`, apiKey: secret }), /不是 JSON|not return JSON/);
  } finally { await srv.close(); }

  // 超时：上游不回应，用很短的 timeoutMs
  const slow = await listen(() => { /* 不回应 */ });
  try {
    await assert.rejects(
      fetchChannelModels({ kind: 'openai', endpoint: `${slow.base}/v1`, apiKey: secret }, { timeoutMs: 60 }),
      (e: unknown) => e instanceof Problem && e.status === 502 && /超时|did not respond/.test(String((e.body('zh') as { title?: string }).title)),
    );
  } finally { await slow.close(); }

  // 连不上：先占端口再关掉
  const gone = await listen((_req, res) => res.end());
  const deadBase = gone.base;
  await gone.close();
  await assert.rejects(
    fetchChannelModels({ kind: 'openai', endpoint: `${deadBase}/v1`, apiKey: secret }),
    (e: unknown) => e instanceof Problem && e.status === 502 && /连不上端点|Could not reach the endpoint/.test(String((e.body('zh') as { title?: string }).title)),
  );
});

test('fetchChannelModelsSchema：空串端点 / Key / 通道 id 当作未传，kind 只收 openai 与 anthropic', () => {
  const a = fetchChannelModelsSchema.parse({ kind: 'openai', endpoint: ' http://127.0.0.1:3425/v1/ ', apiKey: '' });
  assert.deepEqual([a.kind, a.endpoint, a.apiKey, a.channelId], ['openai', 'http://127.0.0.1:3425/v1', undefined, undefined]);
  const b = fetchChannelModelsSchema.parse({ kind: 'anthropic', endpoint: '', apiKey: 'k', channelId: '' });
  assert.deepEqual([b.kind, b.endpoint, b.apiKey, b.channelId], ['anthropic', undefined, 'k', undefined]);
  assert.equal(fetchChannelModelsSchema.safeParse({ kind: 'gemini' }).success, false);
});

test('重复通道判定：同端点同模型同密钥才算重复，不同密钥 / 端点 / 模型放行', () => {
  const rows = [
    { id: 'a', endpoint: 'http://127.0.0.1:3425/v1', model: 'm', apiKeyEnc: 'enc:AAA' },
    { id: 'b', endpoint: 'http://127.0.0.1:3425/v1', model: 'm', apiKeyEnc: 'enc:BBB' },
    { id: 'c', endpoint: 'http://127.0.0.1:3425/v1', model: 'other', apiKeyEnc: 'enc:AAA' },
    { id: 'd', endpoint: null, model: 'local-m', apiKeyEnc: null },
  ];
  const decrypt = (enc: string) => enc.slice(4);
  const dup = (candidate: { endpoint: string | null; model: string; apiKey?: string }) => findDuplicateChannel(rows, candidate, decrypt)?.id;
  assert.equal(dup({ endpoint: 'http://127.0.0.1:3425/v1', model: 'm', apiKey: 'AAA' }), 'a');
  assert.equal(dup({ endpoint: 'http://127.0.0.1:3425/v1', model: 'm', apiKey: 'BBB' }), 'b');
  assert.equal(dup({ endpoint: 'http://127.0.0.1:3425/v1', model: 'm', apiKey: 'CCC' }), undefined, '不同密钥视为有意并存');
  assert.equal(dup({ endpoint: 'http://127.0.0.1:3425/v1', model: 'other', apiKey: 'AAA' }), 'c');
  assert.equal(dup({ endpoint: 'http://127.0.0.1:3425/v1', model: 'm' }), undefined, '没带密钥不算同密钥');
  assert.equal(dup({ endpoint: null, model: 'local-m' }), 'd', '本机订阅都无密钥，按同密钥算');
  assert.equal(dup({ endpoint: null, model: 'local-m', apiKey: 'k' }), undefined);
  assert.equal(sameChannelSecret('enc:AAA', 'AAA', () => { throw new Error('bad ciphertext'); }), false, '解密失败不当作重复');
  const p = problems.duplicateChannel('a');
  assert.equal(p.status, 409);
  assert.equal(p.type, '/errors/duplicate-channel');
  assert.equal(p.extra.existingChannelId, 'a');
  assert.equal(problems.duplicateChannel().extra.existingChannelId, undefined);
  // 类型对齐：模型字段名固定
  const m: ChannelModelDto = { id: 'x' };
  assert.equal(m.id, 'x');
});
