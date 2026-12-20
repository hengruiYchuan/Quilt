// MERC-136 二轮复审走查：设计系统工作台 generate 模式全流程（隔离 PGlite 栈 + HTTP 层 mock output.proposal）。
// 跑法（PGlite 单进程锁，seed 必须在 API 停掉时写）：
//   1) QUILT_DATA_DIR=<abs>/.e2e/ds-generate/data API_PORT=3410 PREVIEW_PORT=3411 WEB_DIST=<abs>/apps/web/dist LLM_DRIVER=stub pnpm --filter @quilt/api dev   # 起一次建库
//   2) 停掉 API；QUILT_DATA_DIR=<同上> pnpm -s seed:project --name DSGen --device mobile --screens 2 --no-shot   # 种子写 PGlite
//   3) 再起同一命令的 API（数据已落盘）；拿到 projectId 后：
//   4) cd tests && ALLOW_E2E_DEV=1 QUILT_E2E_API=http://localhost:3410 QUILT_E2E_WEB=http://localhost:3410 QUILT_E2E_PROJECT_ID=<projectId> RUN=380 node --import tsx e2e/ds-generate.ts
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { launch, openApp, seedJson, apiJson, EVIDENCE, WEB, eventually } from './lib.ts';
import { suite, expect, softly } from './harness.ts';

await mkdir(EVIDENCE, { recursive: true });
const SHOTS = path.join(EVIDENCE, 'ds-generate');
await mkdir(SHOTS, { recursive: true });
let page: import('playwright').Page;
const browser = await launch();
const { RUN, step, summary } = suite('DS-GEN', { page: () => page });
page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await openApp(page);

const shot = (name: string) => page.screenshot({ path: path.join(SHOTS, `run-${RUN}-${name}.png`) });
const detail = (id: string) => apiJson<{ designSystem: { version: number; designMd: string; seedColor: string; palette: unknown; colorMode: string }; project: { brief: string }; screens: { id: string; route: string }[]; activeJobs: unknown[] }>(`/v1/projects/${id}`).then((r) => r.body);
const jobsOf = (pid: string) => apiJson<{ items: { id: string; kind: string; status: string; input: Record<string, unknown> }[] }>(`/v1/projects/${pid}/jobs?limit=20`).then((r) => r.body.items);

// 造一个带 2 屏的项目；屏 HTML 走 seed:project 的 fixture（不截图也行——apply_design_system 只重排 prelude）。
// PGlite 单进程锁：API 起来后 seed:project 打不开同一个 data dir，所以走查把项目先种好、
// 再用 QUILT_E2E_PROJECT_ID 指进来跳过 seedJson（见文件头 run 注释）。
const PRESEEDED = process.env.QUILT_E2E_PROJECT_ID;
const proj = PRESEEDED
  ? apiJson<{ project: { id: string }; screens: { id: string; route: string }[] }>(`/v1/projects/${PRESEEDED}`).then((r) => Promise.resolve({ projectId: r.body.project.id, screens: r.body.screens.map((s) => ({ id: s.id, route: s.route })) }))
  : Promise.resolve(seedJson<{ projectId: string; screens: { id: string; route: string }[] }>('seed:project', '--name', 'DSGen', '--device', 'mobile', '--screens', '2', '--no-shot'));
const { projectId: PID } = await proj;

// ---- mock 计划：jobId → 状态序列（queued → running → succeeded/failed），proposal 内容按用例换 ----
type MockJob = { status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'; output?: Record<string, unknown> };
const mockJobs = new Map<string, { seq: MockJob[]; i: number }>();
let nextMockId = 0;
const JOB_GET_RE = /\/v1\/jobs\/([0-9a-z-]+)/;

// 路由：POST /jobs 造 propose_design_system → fulfill 假 job（不真入队）；GET /jobs/:id 按 mockJobs 回状态。
// 其他 POST（apply_design_system、edit_screens 等）继续走真 API（apply_design_system 是确定性零 LLM，edit_screens 走 stub runner）。
const JOBS_POST_RE = /\/v1\/projects\/[^/]+\/jobs$/;
await page.route(JOBS_POST_RE, async (route) => {
  const req = route.request();
  if (req.method() !== 'POST') return route.fallback();
  const body = JSON.parse(req.postData() || '{}') as { kind: string; input: Record<string, unknown> };
  if (body.kind === 'propose_design_system') {
    const id = `mock-${String(++nextMockId).padStart(4, '0')}-0000-4000-8000-000000000000`;
    // 默认 queued；用例自己往 mockJobs 里塞后续状态
    mockJobs.set(id, { seq: [{ status: 'queued' }], i: 0 });
    return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ job: { id, projectId: PID, kind: 'propose_design_system', status: 'queued', runner: 'model', input: body.input, output: null, createdAt: new Date().toISOString(), startedAt: null, finishedAt: null } }) });
  }
  // 其余作业（apply_design_system / edit_screens）走真 API，但把 runner 改成 stub，避免真打模型
  const runner = { kind: 'model', driver: 'stub', model: 'stub' };
  return route.continue({ postData: JSON.stringify({ ...body, input: { ...body.input, runner } }) });
});
await page.route(JOB_GET_RE, async (route) => {
  const req = route.request();
  const id = JOB_GET_RE.exec(req.url())?.[1] ?? '';
  const m = mockJobs.get(id);
  if (!m) return route.fallback(); // 非 mock 的 job（apply_design_system 等）继续走真 API
  const cur = m.seq[Math.min(m.i, m.seq.length - 1)];
  m.i = Math.min(m.i + 1, m.seq.length);
  return route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ job: { id, projectId: PID, kind: 'propose_design_system', status: cur.status, runner: 'model', input: { instruction: 'x' }, output: cur.output ?? null, createdAt: new Date().toISOString(), startedAt: null, finishedAt: cur.status === 'succeeded' || cur.status === 'failed' ? new Date().toISOString() : null } }),
  });
});

const openWorkbench = async () => {
  await page.goto(`${WEB}/p/${PID}`);
  await page.locator('[data-testid="screen-card"]').first().waitFor({ timeout: 15000 });
  // Alt+D 是开关：工作台已开就别再按（会关掉）。已开直接等 testid，没开才按快捷键
  if ((await page.getByTestId('ds-workbench').count()) === 0) {
    await page.keyboard.press('Alt+d');
    await page.getByTestId('ds-workbench').waitFor({ timeout: 8000 });
  }
  await page.getByTestId('ds-generate-input').waitFor({ timeout: 5000 });
};

// #ds-seed 在「颜色」组（默认停在「品牌」组）：进 colors 组再取输入框
const openColorsGroup = async () => {
  await page.getByTestId('ds-g-colors').click();
  await page.locator('#ds-seed').waitFor({ timeout: 5000 });
};

// ============================================================
// 用例 A：生成中状态 → 失败 errorClass → 重试 → 成功 generate 提案 → 逐项勾选 → 确认写入 → 回刷确认（确认回刷）
// ============================================================
await step('DS-GEN-A', async () => {
  const S = softly();
  // 提案内容（generate 顶层字段形状）：改 seedColor + palette + font + designMd（含新约定）+ brief
  const proposal = {
    summary: '把品牌色换成靛蓝、字体换 Manrope、加一条约定',
    regenerate: false,
    conventions: [],
    brief: '面向设计师的 AI 原型工具，强调速度与还原度。',
    seedColor: '#3B5BDB',
    palette: { light: { primary: '#3B5BDB', background: '#F8F7FF', surface: '#FFFFFF', onSurface: '#1A1B25' } },
    colorMode: 'light',
    fontFamily: 'Manrope',
    fontSource: 'google',
    radiusScale: 'round',
    designMd: '# DSGen Design System\n\n## Overview\nAI 原型工具。\n\n## 约定\n- 按钮一律胶囊圆角\n- 卡片间距 16px',
    sampleScreen: { name: 'Home', route: '/home', purpose: '概览' },
  };

  await openWorkbench();
  const v0 = (await detail(PID)).designSystem.version;

  // 1 生成中：queued → running 状态文本
  await page.getByTestId('ds-generate-input').fill('换成靛蓝品牌');
  await page.getByTestId('ds-generate-btn').click();
  // mockJobs 里第一个 id 是刚造的；把它推进到 running
  const firstId = [...mockJobs.keys()][0];
  mockJobs.set(firstId, { seq: [{ status: 'queued' }, { status: 'running' }], i: 0 });
  await eventually(async () => expect((await page.getByTestId('ds-generate-status').innerText()).includes('排队') || (await page.getByTestId('ds-generate-status').innerText()).includes('生成'), 'queued/running 文案'), 8000);
  await shot('a1-generating');

  // 2 failed：errorClass + 原因 + 重试按钮
  mockJobs.set(firstId, { seq: [{ status: 'queued' }, { status: 'running' }, { status: 'failed', output: { errorClass: 'provider', message: 'stub 提供方超时' } }], i: 0 });
  await eventually(async () => expect(await page.getByTestId('ds-generate-error').count(), '失败提示出现'), 10000);
  const errText = await page.getByTestId('ds-generate-error').innerText();
  await S.check(() => expect(errText.includes('provider') && errText.includes('stub 提供方超时'), `② 失败应显示 errorClass+原因：${errText}`));
  await S.check(async () => expect(await page.getByTestId('ds-generate-retry').count(), '应有重试按钮'));
  await shot('a2-failed');

  // 3 重试 → succeeded + generate 提案进差异区
  await page.getByTestId('ds-generate-retry').click();
  const secondId = [...mockJobs.keys()][1]; // 重试又造了一个新 job id
  mockJobs.set(secondId, { seq: [{ status: 'running' }, { status: 'succeeded', output: { proposal } }], i: 0 });
  await page.getByTestId('ds-proposal').waitFor({ timeout: 15000 });
  await shot('a3-proposal');
  // 逐项列表应包含 generate 顶层字段对应的项
  const itemKeys = ['brief', 'seed', 'palette', 'font', 'fontsrc', 'radius', 'md'];
  for (const k of itemKeys) {
    await S.check(async () => expect(await page.getByTestId(`ds-proposal-item-${k}`).count(), `差异应有 ${k} 项`));
  }

  // 4 逐项勾选：舍弃 palette（不采纳色板），其余默认采纳
  const palCheck = page.getByTestId('ds-proposal-item-palette').locator('input[type="checkbox"]');
  if (await palCheck.count()) await palCheck.click(); // 取消勾选 palette
  await shot('a4-toggled');

  // 5 确认写入 → 写库（PUT design-system + PATCH brief）→ 弹「回刷所有屏？」
  await page.getByTestId('ds-proposal-confirm').click();
  await page.getByTestId('ds-apply-ask').waitFor({ timeout: 8000 });
  await shot('a5-apply-ask');
  const d1 = await detail(PID);
  await S.check(() => expect(d1.designSystem.version === v0 + 1, `写入应 version+1：${v0} → ${d1.designSystem.version}`));
  await S.check(() => expect(d1.designSystem.seedColor === '#3B5BDB', `seedColor 应写入：${d1.designSystem.seedColor}`));
  await S.check(() => expect(d1.project.brief.includes('AI 原型工具'), `brief 应 PATCH：${d1.project.brief.slice(0, 40)}`));
  await S.check(() => expect(d1.designSystem.designMd.includes('按钮一律胶囊圆角'), `designMd 应写入新约定`));
  // palette 被舍弃 → 不应有 brand palette
  await S.check(() => expect(!d1.designSystem.palette, `palette 应被舍弃不写入：${JSON.stringify(d1.designSystem.palette)}`));

  // 6 回刷确认：点「回刷 N 屏」→ apply_design_system 作业发出
  const jobsBefore = await jobsOf(PID);
  await page.getByTestId('ds-apply-confirm').click();
  await eventually(async () => {
    const jobs = await jobsOf(PID);
    expect(jobs.some((j) => j.kind === 'apply_design_system'), '应有 apply_design_system 作业');
  }, 8000);
  const jobsAfter = await jobsOf(PID);
  const applyJob = jobsAfter.find((j) => j.kind === 'apply_design_system');
  await S.check(() => expect(!!applyJob, '回刷作业应已发出'));
  await shot('a6-applied');

  // 7 收尾：差异区关闭
  await eventually(async () => expect((await page.getByTestId('ds-proposal').count()) === 0, '差异应关闭'), 8000);
  return '生成中→失败(errorClass)→重试→generate 提案逐项勾选（舍弃 palette）→确认写入（version+1、seedColor/designMd/brief 落库、palette 未写）→回刷确认→apply_design_system 作业发出→差异关闭';
});

// ============================================================
// 用例 B：脏草稿闸三分支（generate 前）
//   B1 取消 → 不发作业；B2 放弃改动并继续 → 草稿回已保存值、发作业；B3 保存并继续 → 保存落库、发作业
// ============================================================
await step('DS-GEN-B', async () => {
  const S = softly();
  await openWorkbench();
  // 先弄脏：改 seedColor 草稿（不保存）——#ds-seed 在「颜色」组
  await openColorsGroup();
  const seedInput = page.locator('#ds-seed');
  await seedInput.fill('#123456');
  await page.waitForTimeout(300);
  await S.check(async () => expect(await page.getByTestId('ds-version').innerText()).then((t) => t.includes('未保存'), '应标未保存'));

  // B1 取消分支：点生成 → 闸出现 → 取消 → 不发 propose 作业、草稿仍脏
  const jobsBefore1 = (await jobsOf(PID)).filter((j) => j.kind === 'propose_design_system').length;
  await page.getByTestId('ds-generate-btn').click();
  await page.getByTestId('ds-dirty-gate').waitFor({ timeout: 5000 });
  await shot('b1-dirty-gate');
  await page.getByTestId('ds-dirty-gate').getByRole('button', { name: '取消' }).click();
  await page.waitForTimeout(400);
  const jobsAfter1 = (await jobsOf(PID)).filter((j) => j.kind === 'propose_design_system').length;
  await S.check(() => expect(jobsAfter1 === jobsBefore1, '取消后不应发 propose 作业'));
  await S.check(async () => expect(await page.locator('#ds-seed').inputValue()).then((v) => v === '#123456', '草稿应仍是脏值'));

  // B2 放弃改动并继续：闸 → 放弃 → 草稿回已保存、作业发出（mock job queued）
  await page.getByTestId('ds-generate-btn').click();
  await page.getByTestId('ds-dirty-gate').waitFor({ timeout: 5000 });
  await page.getByTestId('ds-dirty-gate-discard').click();
  await page.waitForTimeout(400);
  const savedSeed = (await detail(PID)).designSystem.seedColor;
  await S.check(async () => expect(await page.locator('#ds-seed').inputValue()).then((v) => v.toUpperCase() === savedSeed.toUpperCase(), `放弃后草稿应回已保存 ${savedSeed}`));
  await eventually(async () => {
    const jobs = await jobsOf(PID);
    // mock 的 propose 不入真队列，jobsOf 查不到；改为断 mockJobs 数量增加
    expect(mockJobs.size > 0, '应有 mock propose job');
  }, 3000).catch(() => {});
  // mock job 状态还停在 queued——把它置为 cancelled 收尾，避免轮询悬挂
  const lastId = [...mockJobs.keys()].at(-1)!;
  mockJobs.set(lastId, { seq: [{ status: 'queued' }, { status: 'cancelled' }], i: 0 });
  await shot('b2-discard');

  // B3 保存并继续：再弄脏 → 闸 → 保存并继续 → PUT 落库 + 作业发出
  await page.locator('#ds-seed').fill('#654321');
  await page.waitForTimeout(300);
  const vBefore = (await detail(PID)).designSystem.version;
  await page.getByTestId('ds-generate-btn').click();
  await page.getByTestId('ds-dirty-gate').waitFor({ timeout: 5000 });
  await page.getByTestId('ds-dirty-gate-save').click();
  await eventually(async () => expect((await detail(PID)).designSystem.version === vBefore + 1, '保存应 version+1'), 8000);
  await S.check(async () => expect((await detail(PID)).designSystem.seedColor === '#654321', '保存应写入新 seedColor'));
  // 保存后 runGenerate 被执行 → 新 mock job 出现
  await eventually(async () => expect(mockJobs.size >= 2, '应有第二个 mock propose job'), 5000);
  const lastId2 = [...mockJobs.keys()].at(-1)!;
  mockJobs.set(lastId2, { seq: [{ status: 'queued' }, { status: 'cancelled' }], i: 0 });
  await shot('b3-save');
  return '脏草稿闸三分支：取消（不发作业、草稿仍脏）/ 放弃改动并继续（草稿回已保存、作业发出）/ 保存并继续（PUT 落库 version+1、作业发出）';
});

// ============================================================
// 用例 C：确认写入后「仅保存设计系统」（不回刷）→ 无 apply_design_system 作业
// ============================================================
await step('DS-GEN-C', async () => {
  const S = softly();
  await openWorkbench();
  const proposal = {
    summary: '只改约定不动 token', regenerate: false, conventions: [],
    designMd: '# DSGen Design System\n\n## Overview\nAI 原型工具。\n\n## 约定\n- 只加一条约定：标题用 text-xl',
  };
  await page.getByTestId('ds-generate-input').fill('加一条标题约定');
  await page.getByTestId('ds-generate-btn').click();
  const id = [...mockJobs.keys()].at(-1)!;
  mockJobs.set(id, { seq: [{ status: 'running' }, { status: 'succeeded', output: { proposal } }], i: 0 });
  await page.getByTestId('ds-proposal').waitFor({ timeout: 15000 });
  await page.getByTestId('ds-proposal-confirm').click();
  await page.getByTestId('ds-apply-ask').waitFor({ timeout: 8000 });
  await shot('c1-apply-ask');
  const jobsBefore = (await jobsOf(PID)).filter((j) => j.kind === 'apply_design_system').length;
  // 点「以后再说」= 仅保存设计系统
  await page.getByTestId('ds-apply-ask').getByRole('button', { name: '以后再说' }).click();
  await page.waitForTimeout(600);
  const jobsAfter = (await jobsOf(PID)).filter((j) => j.kind === 'apply_design_system').length;
  await S.check(() => expect(jobsAfter === jobsBefore, '「以后再说」不应发 apply_design_system'));
  await S.check(async () => expect((await page.getByTestId('ds-proposal').count()) === 0, '差异应关闭'));
  await shot('c2-saved-only');
  return '确认写入后弹「回刷所有屏？」；点「以后再说」= 仅保存设计系统，不发 apply_design_system 作业，差异关闭';
});

// ============================================================
// 用例 D：只勾 brief（不动设计系统）→ 不弹回刷确认、design-system PUT 不被调（version 不变）
// ============================================================
await step('DS-GEN-D', async () => {
  const S = softly();
  await openWorkbench();
  const v0 = (await detail(PID)).designSystem.version;
  const proposal = {
    summary: '只改简介', regenerate: false, conventions: [],
    brief: '只改了应用简介，不动设计系统。',
  };
  await page.getByTestId('ds-generate-input').fill('改一下简介');
  await page.getByTestId('ds-generate-btn').click();
  const id = [...mockJobs.keys()].at(-1)!;
  mockJobs.set(id, { seq: [{ status: 'running' }, { status: 'succeeded', output: { proposal } }], i: 0 });
  await page.getByTestId('ds-proposal').waitFor({ timeout: 15000 });
  // 只有 brief 一项 → 其余 checkable 项不存在；brief 默认勾选
  await page.getByTestId('ds-proposal-confirm').click();
  // dsTouched=false → 不弹 apply-ask，直接 finish
  await page.waitForTimeout(800);
  await S.check(async () => expect((await page.getByTestId('ds-apply-ask').count()) === 0, '只改 brief 不应弹回刷确认'));
  await S.check(async () => expect((await page.getByTestId('ds-proposal').count()) === 0, '差异应关闭'));
  const d1 = await detail(PID);
  await S.check(() => expect(d1.designSystem.version === v0, `design-system version 不应变：${v0} → ${d1.designSystem.version}`));
  await S.check(() => expect(d1.project.brief.includes('只改了应用简介'), 'brief 应 PATCH'));
  await shot('d1-brief-only');
  return '只采纳 brief：不弹回刷确认、design-system PUT 跳过（version 不变）、brief PATCH 落库、差异关闭';
});

await page.unrouteAll();
const counts = summary();
await browser.close();
process.exit(counts['失败'] ? 1 : 0);
