import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProposal, buildProposalChoice, type GenerateProposal } from '../../../apps/web/src/panels/designProposal.ts';

// 设计系统 AI 生成提案的归一化（MERC-136 复审第 3 点 / MERC-135 mode="generate" 契约）：
// 顶层 generate 字段与 revise tokens{} 两种形状都收，脏字段按后端 sanitize 同口径丢弃。
// 只测纯逻辑，不依赖 React / DOM。

const base = { summary: 's', regenerate: false, conventions: [] as string[] };

test('revise 形状：tokens{} 三格映射到顶层视图', () => {
  const p = normalizeProposal({
    ...base,
    conventions: ['规则一'],
    tokens: { seedColor: '#3b5bdb', fontFamily: 'Inter', radiusScale: 'round' },
  } as never);
  assert.ok(p);
  assert.equal(p!.seedColor, '#3b5bdb'); // revise 不做大写归一（generate 才归一）
  assert.equal(p!.fontFamily, 'Inter');
  assert.equal(p!.radiusScale, 'round');
  assert.deepEqual(p!.conventions, ['规则一']);
  assert.equal(p!.palette, undefined);
});

test('generate 形状：seedColor 大写、palette/colorMode、brief 截 2000', () => {
  const p = normalizeProposal({
    ...base,
    seedColor: '#c2410c',
    palette: { light: { primary: '#111' }, dark: { primary: '#eee' } },
    colorMode: 'dark',
    brief: 'x'.repeat(3000),
    designMd: '# App\n\n## 约定\n- 规则',
    sampleScreen: { name: '首页', route: '/home', purpose: 'p', junk: 1 },
  } as never);
  assert.ok(p);
  assert.equal(p!.seedColor, '#C2410C');
  assert.equal(p!.colorMode, 'dark'); // 有 palette.dark → 保留 dark
  assert.equal(p!.brief!.length, 2000);
  assert.equal(p!.designMd, '# App\n\n## 约定\n- 规则');
  assert.deepEqual(p!.sampleScreen, { name: '首页', route: '/home', purpose: 'p' }); // junk 被剥
});

test('colorMode=dark 无 palette.dark → 回落 light（契约）', () => {
  const p = normalizeProposal({ ...base, colorMode: 'dark', palette: { light: { primary: '#111' } } } as never);
  assert.equal(p!.colorMode, 'light');
});

test('palette 形状不合法（无 light）→ 整组丢弃', () => {
  const p = normalizeProposal({ ...base, palette: { dark: { primary: '#eee' } }, colorMode: 'dark' } as never);
  assert.equal(p!.palette, undefined);
  assert.equal(p!.colorMode, 'light'); // colorMode dark 无 dark 色板 → 回落
});

test('fontSource/fontUrl 原子组：url 必须配合法 https fontUrl，否则整组丢弃', () => {
  const ok = normalizeProposal({ ...base, fontSource: 'url', fontUrl: 'https://fonts.bunny.net/x.css', fontFamily: 'Manrope' } as never);
  assert.equal(ok!.fontSource, 'url');
  assert.equal(ok!.fontUrl, 'https://fonts.bunny.net/x.css');

  const bad = normalizeProposal({ ...base, fontSource: 'url', fontUrl: 'http://insecure/x.css' } as never);
  assert.equal(bad!.fontSource, undefined); // 整组不出
  assert.equal(bad!.fontUrl, undefined);

  const sys = normalizeProposal({ ...base, fontSource: 'system', fontUrl: 'https://x' } as never);
  assert.equal(sys!.fontSource, 'system');
  assert.equal(sys!.fontUrl, null); // 非 url 来源清掉 fontUrl

  const bogus = normalizeProposal({ ...base, fontSource: 'local' } as never);
  assert.equal(bogus!.fontSource, undefined); // 非法枚举丢弃
});

test('radiusScale 非法值丢弃；seedColor 非 hex 丢弃；conventions 滤非字符串', () => {
  const p = normalizeProposal({
    ...base,
    radiusScale: 'huge',
    seedColor: 'red',
    conventions: ['好', 42, null, '也好'] as never,
  } as never);
  assert.equal(p!.radiusScale, undefined);
  assert.equal(p!.seedColor, undefined);
  assert.deepEqual(p!.conventions, ['好', '也好']);
});

test('空 / null 输入 → null', () => {
  assert.equal(normalizeProposal(null), null);
  assert.equal(normalizeProposal(undefined), null);
});

// ---- buildProposalChoice：勾选子集 → ProposalWrite 组装（MERC-136 复审第 3 点）----
// 覆盖：原子组（palette+colorMode、fontSource+fontUrl）、exists/on 双判、designMd 与约定互斥、
// 未勾选项不写库、conventionsTouched 判据。

const pal = { light: { primary: '#111111' } } as never;
const mkProposal = (over: Partial<GenerateProposal> = {}): GenerateProposal => ({
  summary: '', regenerate: true, conventions: ['新规则'], ...over,
});
const allOn = () => true;

test('buildProposalChoice：全采纳 → 各组原子字段齐全', () => {
  const proposal = mkProposal({
    seedColor: '#ABCDEF', palette: pal, colorMode: 'dark',
    fontFamily: 'Inter', fontSource: 'url', fontUrl: 'https://fonts.example/x.css',
    radiusScale: 'round', brief: '一句话', designMd: '# MD',
  });
  const { write, conventionsTouched } = buildProposalChoice({
    exists: new Set(['brief', 'seed', 'palette', 'font', 'fontsrc', 'radius', 'md']),
    on: allOn,
    proposal,
    existingConventions: [],
    mdTo: proposal.designMd,
    seedTo: proposal.seedColor, palTo: proposal.palette, modeTo: proposal.colorMode,
    fontTo: proposal.fontFamily, fontSrcTo: proposal.fontSource, fontUrlTo: proposal.fontUrl ?? '',
    radiusToKey: proposal.radiusScale, briefTo: proposal.brief,
  });
  assert.equal(write.seedColor, '#ABCDEF');
  assert.deepEqual(write.palette, pal);
  assert.equal(write.colorMode, 'dark'); // palette 采纳带上 colorMode
  assert.equal(write.fontFamily, 'Inter');
  assert.equal(write.fontSource, 'url');
  assert.equal(write.fontUrl, 'https://fonts.example/x.css');
  assert.equal(write.radiusScale, 'round');
  assert.equal(write.designMd, '# MD');
  assert.equal(write.brief, '一句话');
  assert.equal(write.conventions, undefined); // md 项采纳 → 约定节不单独写（互斥）
  assert.equal(conventionsTouched, true);
});

test('buildProposalChoice：只勾 colorMode（无 palette 项）→ 只写 colorMode', () => {
  const { write } = buildProposalChoice({
    exists: new Set(['colormode']), on: allOn,
    proposal: mkProposal({ colorMode: 'light' }),
    existingConventions: [], mdTo: undefined,
    modeTo: 'light',
  });
  assert.equal(write.colorMode, 'light');
  assert.equal(write.palette, undefined);
});

test('buildProposalChoice：palette 采纳但 colorMode 未变（modeTo 空）→ palette 单写', () => {
  const { write } = buildProposalChoice({
    exists: new Set(['palette']), on: allOn,
    proposal: mkProposal({ palette: pal, colorMode: 'light' }),
    existingConventions: [], mdTo: undefined,
    palTo: pal, // modeTo 省略
  });
  assert.deepEqual(write.palette, pal);
  assert.equal(write.colorMode, undefined);
});

test('buildProposalChoice：fontsrc 非 url → fontUrl 清 null；勾掉 fontsrc → 整组不写', () => {
  const sys = buildProposalChoice({
    exists: new Set(['fontsrc']), on: allOn,
    proposal: mkProposal({ fontSource: 'system' }),
    existingConventions: [], mdTo: undefined,
    fontSrcTo: 'system', fontUrlTo: 'https://stale',
  });
  assert.equal(sys.write.fontSource, 'system');
  assert.equal(sys.write.fontUrl, null);

  const off = buildProposalChoice({
    exists: new Set(['fontsrc']), on: (k) => k !== 'fontsrc',
    proposal: mkProposal({ fontSource: 'url', fontUrl: 'https://x' }),
    existingConventions: [], mdTo: undefined,
    fontSrcTo: 'url', fontUrlTo: 'https://x',
  });
  assert.equal(off.write.fontSource, undefined);
  assert.equal(off.write.fontUrl, undefined);
});

test('buildProposalChoice：不存在的项即使 on()=true 也不写（防空 conventions 误清库）', () => {
  const { write, conventionsTouched } = buildProposalChoice({
    exists: new Set(['seed']), // diff 里没有 conventions 项
    on: allOn,
    proposal: mkProposal({ conventions: [] }),
    existingConventions: ['旧'], mdTo: undefined,
    seedTo: '#111111',
  });
  assert.equal(write.conventions, undefined);
  assert.equal(write.seedColor, '#111111');
  assert.equal(conventionsTouched, false); // 无 md、无 conventions 项 → 不触发重生成选项
});

test('buildProposalChoice：约定清单无新增 → conventionsTouched=false（不误判设计语言变更）', () => {
  const { conventionsTouched } = buildProposalChoice({
    exists: new Set(['conventions']), on: allOn,
    proposal: mkProposal({ conventions: ['旧'] }), // 与现有完全一致
    existingConventions: ['旧'], mdTo: undefined,
  });
  assert.equal(conventionsTouched, false);
});
