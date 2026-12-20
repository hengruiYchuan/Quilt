import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  fontFamilySchema, fontUrlSchema, globalBlocksOf, parseConventions, tokensFromSeed, fontFace,
  type AssetDto, type ColorMode, type DesignProposalDto, type DesignSystemDto, type FontSource,
  type Palette, type ProjectDto, type ScreenDto, type Tokens,
} from '@quilt/core/browser';
import { api, ApiError } from '@/lib/api';
import { useToast } from '@/lib/toast';
import { Button, IconButton, Input, Textarea, cn } from '@/ui/ui';
import { ConfirmDialog, Overlay, useModal } from '@/ui/modal';
import { AssetsSection, PaletteSection } from '@/panels/BrandSections';
import { PresetsSection } from '@/panels/PresetsSection';
import { StyleGuideCard } from '@/canvas/StyleGuideCard';
import { FONTS, SYSTEM_FONTS, FONT_SOURCE_OPTIONS, RADIUS, SWATCH_EDGE } from './designOptions';
import { SAVE_KEYS, drafts, normalized, rebase, same, sameFields, savedFields, type Fields } from './designDraft';
import { useT, type TFn } from '@/i18n';
import panelsMessages from '@/i18n/locales/panels-design';
import canvasMessages from '@/i18n/locales/canvas-page';
import commonMessages from '@/i18n/locales/common';
import { X, Sparkles } from 'lucide-react';

// ---------------------------------------------------------------------------
// 设计系统工作台（v1.67，REQ-EDIT-003 / REQ-CORE-016）：全屏三栏——左导航 / 中实时预览 / 右属性编辑 + AI 生成与差异。
// 由 Canvas 以 panel==='design' 打开（ds-entry 钮、⌥D、样例卡单击、旧 ?panel=design 链接都落这里）；
// 右侧竖排工具栏不再有设计系统项。「保存」「放弃改动」「回刷所有屏」「版本」等全部沿用原 DesignPanel 口径，
// 草稿 drafts Map 也共用——工作台关掉再开，未保存改动原样回来。
// ---------------------------------------------------------------------------

type Props = {
  ds: DesignSystemDto;
  project: ProjectDto;
  screens: ScreenDto[];
  assets: AssetDto[];
  busyReason: string | false;
  /** 回刷所有屏（apply_design_system 作业）；与原面板同一路径 */
  onApplyAll: () => Promise<unknown>;
  onClose: () => void;
  /** 保存 / 删除约定 / 素材增删 / 预设套用后重取项目详情；返回详情供调用方确认已落地（写库要用新 version） */
  onSaved: () => Promise<unknown> | void;
  /** 画布层的作业发起器：propose_design_system 与 edit_screens 都走它 */
  startJob: (body: unknown, fallback: string) => Promise<JobLike | null>;
  /** 成功的作业由画布层跟踪；这里需要的只是「发出去了没」与 job.id 用来取产出 */
  modelRunner: unknown;
  /** 提案产出回调：AI 差异预览确认写入的内容交给画布层写库后收尾（重生成 / 回刷）。
   *  generate 模式（MERC-135 mode="generate"）除 conventions/tokens 外还带 palette/colorMode/fontSource/fontUrl/designMd/brief；
   *  字段都是可选的——只写被采纳的那几格，不整份覆盖。 */
  onProposalWrite: (choice: ProposalWrite) => Promise<boolean>;
  /** 提案写入后的收尾（与原 ProposalDialog 同参） */
  onProposalFinish: (regenerate: boolean, tokensChanged: boolean) => Promise<void>;
  /** 外部送来的提案（SSE propose_design_system 成功 → setProposal）——工作台开着时直接显示差异。
   *  兼容 revise（tokens{} 嵌套）与 generate（MERC-135 mode="generate" 顶层字段）两种形状，入口统一过 normalizeProposal。 */
  incomingProposal: DesignProposalDto | null;
  onDismissProposal: () => void;
};
type JobLike = { id: string };

// ---- MERC-135 generate 模式契约（mode="generate"）----
// 后端把整套设计系统草案平铺在 output.proposal 顶层（revise 模式仍是 tokens{} 嵌套）。
// 这里不动 packages/core 的 DesignProposalDto（那是后端子单的地盘），用一个本地扩展类型 + 归一化适配器：
// generate 形状的字段顶层出现即按 generate 处理，revise 形状原样兼容。
type GenerateProposal = {
  summary: string;
  regenerate: boolean;
  conventions: string[];
  /** 完整 DESIGN.md（含 ## 约定 节）；与 conventions 二选一应用，服务端已保证不双写 */
  designMd?: string;
  brief?: string;
  seedColor?: string;
  palette?: Palette | null;
  colorMode?: ColorMode;
  fontFamily?: string;
  fontSource?: FontSource;
  /** 与 fontSource:'url' 原子绑定（后端契约：url 必须带合法 https fontUrl，拿不到就整组不出） */
  fontUrl?: string | null;
  radiusScale?: 'sharp' | 'default' | 'round';
  /** 仅建议展示、不落库（契约：sampleScreen 只进预览，不写 design-system） */
  sampleScreen?: { name?: string; route?: string; purpose?: string };
};
/** 采纳后交给画布层写库的补丁：design-system 字段 + brief（走 PATCH /projects，不进 design-system diff） */
export type ProposalWrite = {
  conventions?: string[];
  designMd?: string;
  seedColor?: string;
  palette?: Palette | null;
  colorMode?: ColorMode;
  fontFamily?: string;
  fontSource?: FontSource;
  fontUrl?: string | null;
  radiusScale?: 'sharp' | 'default' | 'round';
  brief?: string;
};

const isHex6 = (s: unknown): s is string => typeof s === 'string' && /^#[0-9A-Fa-f]{6}$/.test(s);
const isPalette = (v: unknown): v is Palette => {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  return !!p.light && typeof p.light === 'object';
};
/** 归一化提案：generate 模式字段在顶层，revise 模式在 tokens{}。返回统一视图，未知/脏字段丢弃。 */
function normalizeProposal(raw: DesignProposalDto | null | undefined): GenerateProposal | null {
  if (!raw) return null;
  const r = raw as DesignProposalDto & Record<string, unknown>;
  const tok = (raw.tokens ?? {}) as Record<string, unknown>;
  // generate 判据：顶层出现 palette / colorMode / designMd / brief / sampleScreen 任一（revise 永远不会有）
  const isGenerate = 'palette' in r || 'colorMode' in r || 'designMd' in r || 'brief' in r || 'sampleScreen' in r
    || 'seedColor' in r || 'fontFamily' in r || 'fontSource' in r || 'fontUrl' in r || 'radiusScale' in r;
  if (!isGenerate) {
    // revise 形状：tokens{} + conventions
    return {
      summary: raw.summary ?? '', regenerate: !!raw.regenerate, conventions: raw.conventions ?? [],
      seedColor: tok.seedColor as string | undefined,
      fontFamily: tok.fontFamily as string | undefined,
      radiusScale: tok.radiusScale as GenerateProposal['radiusScale'],
    };
  }
  const out: GenerateProposal = {
    summary: typeof r.summary === 'string' ? r.summary : '',
    regenerate: !!r.regenerate,
    conventions: Array.isArray(r.conventions) ? r.conventions.filter((c): c is string => typeof c === 'string') : [],
  };
  if (typeof r.designMd === 'string' && r.designMd) out.designMd = r.designMd;
  if (typeof r.brief === 'string' && r.brief.trim()) out.brief = r.brief.trim().slice(0, 2000);
  if (isHex6(r.seedColor)) out.seedColor = r.seedColor.toUpperCase();
  if (isPalette(r.palette)) out.palette = r.palette;
  if (r.colorMode === 'light' || r.colorMode === 'dark') {
    // 服务端契约：colorMode=dark 必须配 palette.dark；没有 dark 色板回落 light
    out.colorMode = r.colorMode === 'dark' && !(out.palette as Palette | undefined)?.dark ? 'light' : r.colorMode;
  }
  if (typeof r.fontFamily === 'string' && r.fontFamily.trim()) out.fontFamily = r.fontFamily.trim();
  // fontSource/fontUrl 原子组：url 必须有合法 https fontUrl，否则整组不出（与后端 sanitize 同口径）
  if (r.fontSource === 'google' || r.fontSource === 'system' || r.fontSource === 'url') {
    if (r.fontSource === 'url') {
      const u = typeof r.fontUrl === 'string' ? r.fontUrl.trim() : '';
      if (/^https:\/\/[^\s"'<>]+$/.test(u)) { out.fontSource = 'url'; out.fontUrl = u; }
      // 拿不到合法 url：fontSource/fontUrl 整组丢弃（不产出必 400 的 url+null）
    } else { out.fontSource = r.fontSource; out.fontUrl = null; }
  }
  if (r.radiusScale === 'sharp' || r.radiusScale === 'default' || r.radiusScale === 'round') out.radiusScale = r.radiusScale;
  const ss = r.sampleScreen as Record<string, unknown> | undefined;
  if (ss && typeof ss === 'object') out.sampleScreen = { name: ss.name as string | undefined, route: ss.route as string | undefined, purpose: ss.purpose as string | undefined };
  return out;
}

// 工作台左栏分组（DESIGN.md §画布「设计系统工作台」）：品牌 / 颜色 / 字体 / 圆角 / 约定 / 预设 / 高级
type GroupId = 'brand' | 'colors' | 'font' | 'radius' | 'conventions' | 'presets' | 'advanced';
const GROUPS: { id: GroupId; testid: string }[] = [
  { id: 'brand', testid: 'ds-g-brand' },
  { id: 'colors', testid: 'ds-g-colors' },
  { id: 'font', testid: 'ds-g-font' },
  { id: 'radius', testid: 'ds-g-radius' },
  { id: 'conventions', testid: 'ds-g-conventions' },
  { id: 'presets', testid: 'ds-g-presets' },
  { id: 'advanced', testid: 'ds-g-advanced' },
];

export function DesignWorkbench(p: Props) {
  const toast = useToast();
  const t = useT(panelsMessages);
  const tc = useT(commonMessages);
  const tcw = useT(canvasMessages);
  const tokens = p.ds.tokens as Tokens;
  const saved = savedFields(p.ds, p.project);

  // ---- 草稿（与原 DesignPanel 完全同一套 drafts 机制：开关工作台、切面板都不丢）----
  const [form, setForm] = useState<Fields>(() => { const d = drafts.get(p.ds.projectId); return d ? rebase(d.form, d.base, saved, []) : saved; });
  const set = (patch: Partial<Fields>) => setForm((f) => ({ ...f, ...patch }));
  const { seed, font, fontSource, fontUrl, radius, md, palette, colorMode, brief } = form;
  const [fontError, setFontError] = useState<'invalid' | null>(null);
  const [fontUrlError, setFontUrlError] = useState<'notHttps' | 'missing' | null>(null);
  const [saving, setSaving] = useState(false);
  const [askApply, setAskApply] = useState(false);
  const [applying, setApplying] = useState(false);
  const applyAll = async () => { setApplying(true); try { await p.onApplyAll(); } finally { setApplying(false); } };
  const closeRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const applyRef = useRef<HTMLButtonElement>(null);
  const [savingBrief, setSavingBrief] = useState(false);
  const [instruction, setInstruction] = useState(() => drafts.get(p.ds.projectId)?.instruction ?? '');

  const baseRef = useRef(saved);
  const forceRef = useRef<(keyof Fields)[]>([]);
  const savedKey = JSON.stringify(saved);
  useEffect(() => {
    const prev = baseRef.current;
    baseRef.current = saved;
    const force = forceRef.current;
    forceRef.current = [];
    if (same(prev, saved) && !force.length) return;
    setForm((f) => rebase(f, prev, saved, force));
    setFontError(null); setFontUrlError(null);
  }, [savedKey, p.ds.version]); // eslint-disable-line react-hooks/exhaustive-deps
  const formRef = useRef(form); formRef.current = form;
  const instructionRef = useRef(instruction); instructionRef.current = instruction;
  useEffect(() => {
    const id = p.ds.projectId;
    return () => {
      if (sameFields(formRef.current, baseRef.current) && !instructionRef.current) drafts.delete(id);
      else drafts.set(id, { form: formRef.current, base: baseRef.current, instruction: instructionRef.current });
    };
  }, [p.ds.projectId]);

  const [n, sv] = [normalized(form), normalized(saved)];
  const tokenDirty = n.seed !== sv.seed || n.font !== sv.font || n.radius !== sv.radius
    || n.fontSource !== sv.fontSource || (n.fontSource === 'url' && n.fontUrl !== sv.fontUrl)
    || !same(n.palette, sv.palette) || n.colorMode !== sv.colorMode || !same(globalBlocksOf(n.md), globalBlocksOf(sv.md));
  const dirty = tokenDirty || n.md !== sv.md;

  const discard = () => {
    setForm((f) => ({ ...saved, brief: f.brief }));
    setFontError(null); setFontUrlError(null);
    requestAnimationFrame(() => closeRef.current?.focus());
  };

  // 保存成功返回 true（并等 refresh 落地，保证后续写库拿到新 version）；失败 false
  const save = async (): Promise<boolean> => {
    if (!/^#[0-9A-Fa-f]{6}$/.test(seed)) { toast(t('design.seedInvalid'), 'error'); return false; }
    const family = fontFamilySchema.safeParse(font);
    if (!family.success) { setFontError('invalid'); return false; }
    const url = fontSource === 'url' ? fontUrlSchema.safeParse(fontUrl) : null;
    if (fontSource === 'url' && !url?.success) { setFontUrlError(fontUrl.trim() ? 'notHttps' : 'missing'); return false; }
    setSaving(true);
    try {
      await api.designSystem.update(p.ds.projectId, { seedColor: seed.toUpperCase(), fontFamily: family.data, fontSource, fontUrl: url?.success ? url.data : null, radiusScale: radius, palette, colorMode, designMd: md, expectedVersion: p.ds.version });
      forceRef.current = [...forceRef.current, ...SAVE_KEYS];
      toast(t('design.saved'));
      const fresh = await p.onSaved();
      if (p.screens.length && tokenDirty) setAskApply(true);
      return !!fresh;
    } catch (e) {
      toast(e instanceof ApiError && e.type === '/errors/version-conflict' ? t('design.versionConflict') : t('saveFailed'), 'error');
      return false;
    } finally { setSaving(false); }
  };
  const saveBrief = async () => {
    setSavingBrief(true);
    try { await api.projects.patch(p.project.id, { brief: brief.trim() }); forceRef.current = [...forceRef.current, 'brief']; toast(t('design.briefSaved')); p.onSaved(); }
    catch { toast(t('saveFailed'), 'error'); } finally { setSavingBrief(false); }
  };
  const [pendingConvention, setPendingConvention] = useState<number | null>(null);
  const removeConvention = async (i: number) => {
    try { await api.designSystem.update(p.ds.projectId, { conventions: conventions.filter((_, k) => k !== i), expectedVersion: p.ds.version }); toast(t('design.conventionDeleted')); p.onSaved(); }
    catch (e) { toast(e instanceof ApiError && e.type === '/errors/version-conflict' ? t('design.versionConflict') : t('deleteFailed'), 'error'); }
  };

  const conventions = parseConventions(p.ds.designMd);
  const exemplar = p.screens.find((s) => s.id === p.project.exemplarScreenId) ?? null;

  // ---- AI 生成区（v1.67）：propose_design_system 作业（mode="generate"，MERC-135）；产出经 SSE 回来（incomingProposal）或本地 job.output 兜底 ----
  const [genInstruction, setGenInstruction] = useState('');
  // 作业状态机（MERC-136 复审）：queued/running 显示生成中，succeeded 出差异，failed 显示 errorClass+原因并可重试，cancelled 收起
  const [genJob, setGenJob] = useState<{ id: string; status: 'queued' | 'running' } | null>(null);
  const [genError, setGenError] = useState<{ cls?: string; msg?: string } | null>(null);
  const [localProposal, setLocalProposal] = useState<DesignProposalDto | null>(null);
  // 统一归一化：revise 与 generate 两种形状都进 GenerateProposal 视图
  const proposal = useMemo(() => normalizeProposal(p.incomingProposal ?? localProposal), [p.incomingProposal, localProposal]);
  const genBusy = genJob !== null;
  // 轮询 effect 的闭包里要读最新 incomingProposal（SSE 可能比轮询先送到），用 ref 避免陈旧快照
  const incomingRef = useRef(p.incomingProposal); incomingRef.current = p.incomingProposal;

  // 脏草稿闸（MERC-136 复审）：有未保存手改时，生成 / 应用提案前先要求「保存或放弃」，避免 AI 值静默覆盖手改
  const [dirtyGate, setDirtyGate] = useState<{ kind: 'generate' | 'confirm'; run: () => void } | null>(null);
  const guardDirty = (kind: 'generate' | 'confirm', run: () => void) => {
    if (dirty) { setDirtyGate({ kind, run }); return; }
    run();
  };

  const runGenerate = async () => {
    const text = genInstruction.trim() || p.project.name || brief.trim();
    setGenError(null); setLocalProposal(null);
    const job = await p.startJob(
      // mode="generate"：MERC-135 契约——产出整套设计系统草案（brief/seedColor/palette/colorMode/font*/radiusScale/conventions/designMd/sampleScreen）。
      // 共享 jobInputSchemas 由后端子单扩展；在其合入前多余字段会被 zod 剥掉、退化为 revise 语义，前端两种形状都能渲染。
      { kind: 'propose_design_system', input: { instruction: text, runner: p.modelRunner, mode: 'generate' } },
      tcw('design.proposeFailed'),
    );
    if (!job) { setGenError({ msg: tcw('design.proposeFailed') }); return; }
    toast(tcw('design.proposing'));
    // 进入跟踪：轮询 job 直到终态；SSE 的 incomingProposal 仍是差异的主通道，这里负责状态与失败兜底
    setGenJob({ id: job.id, status: 'queued' });
  };

  // 跟踪 propose_design_system 作业直至终态：每 ~1.6s 取一次 job，succeeded 读 output.proposal（SSE 没送到时兜底），
  // failed/cancelled 收状态并给原因。卸载或换作业时清掉。
  useEffect(() => {
    if (!genJob) return;
    const jobId = genJob.id;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const { job } = await api.jobs.get(jobId);
        if (stop) return;
        if (job.status === 'queued' || job.status === 'running') {
          const st = job.status;
          setGenJob((g) => (g && g.id === jobId ? { id: g.id, status: st } : g));
          timer = setTimeout(tick, 1600);
          return;
        }
        // 终态
        setGenJob(null);
        if (job.status === 'succeeded') {
          const out = job.output as { proposal?: DesignProposalDto; errorClass?: string; message?: string } | null;
          const prop = out?.proposal;
          if (prop) { if (!incomingRef.current) setLocalProposal(prop); }
          else setGenError({ cls: out?.errorClass, msg: out?.message ?? tcw('design.proposeFailed') });
        } else if (job.status === 'failed') {
          const out = job.output as { errorClass?: string; message?: string } | null;
          setGenError({ cls: out?.errorClass, msg: out?.message ?? tcw('design.proposeFailed') });
        }
        // cancelled：静默收起
      } catch {
        if (!stop) timer = setTimeout(tick, 3000); // 取不到（网络抖动）退避重试，不丢跟踪
      }
    };
    timer = setTimeout(tick, 600);
    return () => { stop = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [genJob?.id]);

  // ---- 实时预览：按当前草稿 tokens 客户端重算，与服务端 tokensFromSeed 同口径 ----
  // palette 取 palette?.[colorMode] 的扁平键表（服务端 updateDesignSystem 同一写法）；
  // 暗档只在 palette.dark 存在时给——服务端对 colorMode=dark 无 dark 色板会 400。
  const draftTokens = useMemo<Tokens>(() => {
    const mode: ColorMode = palette?.dark ? colorMode : 'light';
    const family = font.trim() || 'Inter';
    return tokensFromSeed(/^#[0-9A-Fa-f]{6}$/.test(seed) ? seed : '#000000', {
      fontFamily: family,
      fontSource,
      fontUrl: fontSource === 'url' ? fontUrl.trim() || null : null,
      radiusScale: radius,
      palette: palette?.[mode] ?? {},
      colorMode: mode,
    });
  }, [seed, font, fontSource, fontUrl, radius, palette, colorMode]);

  // 预览里的字体要真加载：google / url 来源注入 fontFace 的 <link>；system 不发外链
  const fontLink = useMemo(() => fontFace(draftTokens.typography).link, [draftTokens]);
  const canDark = !!palette?.dark;
  const [previewMode, setPreviewMode] = useState<ColorMode>('light');
  useEffect(() => { if (!canDark && previewMode === 'dark') setPreviewMode('light'); }, [canDark, previewMode]);
  const effectivePreviewMode: ColorMode = canDark ? previewMode : 'light';
  const previewTokens = useMemo<Tokens>(() => {
    if (effectivePreviewMode === (palette?.dark ? colorMode : 'light')) return draftTokens;
    // 预览切到与草稿 colorMode 不同的那一档：用同一份 palette 的另一档重算
    const pm: ColorMode = effectivePreviewMode;
    return tokensFromSeed(/^#[0-9A-Fa-f]{6}$/.test(seed) ? seed : '#000000', {
      fontFamily: font.trim() || 'Inter', fontSource, fontUrl: fontSource === 'url' ? fontUrl.trim() || null : null,
      radiusScale: radius, palette: palette?.[pm] ?? {}, colorMode: pm,
    });
  }, [draftTokens, effectivePreviewMode, seed, font, fontSource, fontUrl, radius, palette]);

  // ---- 分组导航：当前组高亮；计数用真实值 ----
  const [group, setGroup] = useState<GroupId>('brand');
  const counts: Record<GroupId, number | null> = {
    brand: null,
    colors: palette ? Object.keys(palette[colorMode] ?? {}).length : 0,
    font: null,
    radius: null,
    conventions: conventions.length,
    presets: null,   // 预设数由 PresetsSection 自己拉，不重复请求
    advanced: p.assets.length,
  };
  const groupLabel = (id: GroupId): string => {
    switch (id) {
      case 'brand': return t('wb.nav.brand');
      case 'colors': return t('wb.nav.colors');
      case 'font': return t('wb.nav.font');
      case 'radius': return t('wb.nav.radius');
      case 'conventions': return t('wb.nav.conventions');
      case 'presets': return t('wb.nav.presets');
      case 'advanced': return t('wb.nav.advanced');
    }
  };

  // ---- 弹层：useModal 管焦点陷阱 / Esc / 焦点归还；工作台根节点拿 slide-in-right 只是为了 e2e 选择器兼容，几何由本类接管 ----
  const ref = useModal<HTMLDivElement>(p.onClose, undefined, undefined, { initialFocus: 'self' });

  return (
    <Overlay onClose={p.onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={t('design.title')}
        data-testid="ds-workbench"
        tabIndex={-1}
        className="slide-in-right chrome fixed inset-0 z-40 flex flex-col bg-(--semantic-color-surface-canvas,canvas) outline-none"
      >
        {/* 顶栏：面包屑 + 版本徽标 + 保存 + 回刷 + 关闭 */}
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border-subtle px-4">
          <nav aria-label={t('wb.crumb')} className="flex min-w-0 items-center gap-1.5 type-body text-text-secondary">
            <span className="truncate font-medium text-text-primary">{p.project.name}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate">{t('design.title')}</span>
          </nav>
          <span className={cn('shrink-0 rounded-pill px-2.5 py-1 type-caption', dirty ? 'tint-warning' : 'fill text-text-secondary')} data-testid="ds-version">
            {t(dirty ? 'design.versionDirty' : 'design.version', { version: p.ds.version })}
          </span>
          <div className="ml-auto flex items-center gap-2">
            {dirty && <span aria-hidden="true" className="size-2 rounded-full bg-warning" title={t('wb.unsavedDot')} data-testid="ds-dirty-dot" />}
            <Button size="sm" onClick={discard} data-testid="ds-discard" disabled={!dirty}>{t('design.discard')}</Button>
            <Button ref={saveRef} size="sm" variant="primary" pending={saving} disabled={!dirty} onClick={save} data-testid="ds-save">{t('design.save')}</Button>
            <Button ref={applyRef} size="sm" pending={applying} disabled={!!p.busyReason || dirty || applying}
              title={dirty ? t('design.applyAllSaveFirst') : t('design.applyAllTitle')}
              onClick={() => void applyAll()} data-testid="ds-apply-all">
              {t('design.applyAll')}{p.screens.length ? ` ${p.screens.length}` : ''}
            </Button>
            <IconButton ref={closeRef} label={tc('close')} size="sm" onClick={p.onClose} data-testid="ds-close"><X size={16} aria-hidden="true" /></IconButton>
          </div>
        </header>

        {/* 三栏 */}
        <div className="flex min-h-0 flex-1">
          {/* 左：分组导航 */}
          <nav aria-label={t('wb.navLabel')} className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border-subtle p-2" data-testid="ds-nav">
            {GROUPS.map((g) => {
              const c = counts[g.id];
              return (
                <button key={g.id} type="button" data-testid={g.testid} aria-current={group === g.id ? 'true' : undefined}
                  onClick={() => setGroup(g.id)}
                  className={cn('flex items-center justify-between gap-2 rounded-md px-3 py-2 text-left type-label focus-ring', group === g.id ? 'fill font-medium text-text-primary' : 'text-text-secondary state-layer')}>
                  <span className="truncate">{groupLabel(g.id)}</span>
                  {c !== null && c > 0 && <span className="shrink-0 rounded-pill bg-(--semantic-color-surface-variant,rgba(0,0,0,.06)) px-1.5 type-caption text-text-secondary">{c}</span>}
                </button>
              );
            })}
          </nav>

          {/* 中：实时预览舞台 */}
          <section aria-label={t('wb.preview')} className="flex min-w-0 flex-1 flex-col items-center gap-3 overflow-y-auto bg-(--semantic-color-surface-canvas,rgba(0,0,0,.03)) p-6" data-testid="ds-preview">
            {fontLink && <div aria-hidden="true" dangerouslySetInnerHTML={{ __html: fontLink }} />}
            {canDark && (
              <div className="seg" role="group" aria-label={t('palette.mode')} data-testid="ds-preview-mode">
                {(['light', 'dark'] as const).map((m) => (
                  <button key={m} type="button" aria-pressed={effectivePreviewMode === m} data-testid={`ds-preview-${m}`}
                    onClick={() => setPreviewMode(m)}
                    className={cn('px-2.5 py-1 type-caption focus-ring', effectivePreviewMode === m ? '' : 'state-layer')}>
                    {t(m === 'light' ? 'palette.light' : 'palette.dark')}
                  </button>
                ))}
              </div>
            )}
            <div className="rounded-lg border border-border-subtle bg-(--semantic-color-surface,white) p-4 shadow-sm" data-color-mode={effectivePreviewMode}>
              <StyleGuideCard tokens={previewTokens} name={p.project.name} palette={palette} colorMode={effectivePreviewMode} assets={p.assets} />
            </div>
            <p className="type-caption text-text-secondary">{t('wb.previewHint')}</p>
          </section>

          {/* 右：当前组属性编辑 + AI 生成 + 差异 */}
          <section aria-label={t('wb.editor')} className="flex w-[28rem] shrink-0 flex-col border-l border-border-subtle" data-testid="ds-editor">
            <div className="scroll min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
              {group === 'brand' && <BrandGroup form={form} set={set} tokens={tokens} project={p.project} exemplar={exemplar} savingBrief={savingBrief} onSaveBrief={saveBrief} />}
              {group === 'colors' && <ColorsGroup form={form} set={set} tokens={tokens} ds={p.ds} />}
              {group === 'font' && <FontGroup form={form} set={set} fontError={fontError} fontUrlError={fontUrlError} />}
              {group === 'radius' && <RadiusGroup radius={radius} set={set} />}
              {group === 'conventions' && <ConventionsGroup ds={p.ds} conventions={conventions} onDelete={setPendingConvention} />}
              {group === 'presets' && <PresetsSection projectId={p.ds.projectId} version={p.ds.version} busy={dirty} onApplied={() => { p.onSaved(); setAskApply(p.screens.length > 0); }} />}
              {group === 'advanced' && (
                <>
                  <MdGroup md={md} set={set} />
                  <AssetsSection projectId={p.ds.projectId} items={p.assets} colors={tokens.colors} onChanged={p.onSaved} />
                </>
              )}
            </div>

            {/* AI 生成区（固定在右栏底部） */}
            <div className="shrink-0 border-t border-border-subtle p-3" data-testid="ds-generate">
              <div className="mb-2 flex items-center gap-1.5 type-label font-semibold text-text-secondary">
                <Sparkles size={14} aria-hidden="true" />{t('wb.generate.title')}
              </div>
              <Textarea
                data-testid="ds-generate-input"
                rows={2}
                value={genInstruction}
                onChange={(e) => setGenInstruction(e.target.value)}
                placeholder={t('wb.generate.placeholder')}
                aria-label={t('wb.generate.label')}
              />
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="type-caption text-text-secondary" data-testid="ds-generate-status">
                  {genBusy ? t(genJob?.status === 'running' ? 'wb.generate.running' : 'wb.generate.queued') : t('wb.generate.hint')}
                </span>
                {genError && !genBusy ? (
                  <Button size="sm" variant="primary" onClick={() => guardDirty('generate', () => void runGenerate())} data-testid="ds-generate-retry">{t('wb.generate.retry')}</Button>
                ) : (
                  <Button size="sm" variant="primary" pending={genBusy} disabled={genBusy} onClick={() => guardDirty('generate', () => void runGenerate())} data-testid="ds-generate-btn">
                    {genBusy ? t('wb.generate.busy') : t('wb.generate.button')}
                  </Button>
                )}
              </div>
              {genError && !genBusy && <p role="alert" className="mt-1.5 type-caption text-error" data-testid="ds-generate-error">{genError.cls ? `[${genError.cls}] ` : ''}{genError.msg ?? tcw('design.proposeFailed')}</p>}
            </div>

            {/* 差异预览区：提案来了就在这里渲染（沿用 ds-proposal 等 testid） */}
            {proposal && (
              <WorkbenchProposal
                proposal={proposal}
                ds={p.ds}
                briefFrom={saved.brief}
                busyReason={p.busyReason}
                screenCount={p.screens.length}
                onGuardConfirm={(run) => guardDirty('confirm', run)}
                onWrite={p.onProposalWrite}
                onFinish={p.onProposalFinish}
                onClose={() => { setLocalProposal(null); p.onDismissProposal(); }}
              />
            )}
          </section>
        </div>

        {p.busyReason && <p className="shrink-0 border-t border-border-subtle px-4 py-1.5 text-right type-caption text-warning" data-testid="ds-apply-blocked">{t('design.applyBlocked', { reason: p.busyReason })}</p>}
      </div>

      {askApply && <ApplyAllDialog count={p.screens.length} blocked={p.busyReason} returnTo={saveRef} fallback={applyRef} onConfirm={() => void applyAll()} onClose={() => setAskApply(false)} />}
      {pendingConvention !== null && conventions[pendingConvention] !== undefined && (
        <ConfirmDialog title={t('design.deleteConvention.title')} body={t('design.deleteConvention.body', { text: conventions[pendingConvention] })} confirmLabel={tc('delete')}
          onCancel={() => setPendingConvention(null)} onConfirm={async () => { const i = pendingConvention; setPendingConvention(null); await removeConvention(i); }} />
      )}

      {/* 脏草稿闸：生成 / 应用提案前，未保存手改必须先「保存」或「放弃」，不静默覆盖（MERC-136 复审） */}
      {dirtyGate && <DirtyGateDialog gate={dirtyGate} saving={saving} onSaveContinue={async () => {
        const run = dirtyGate.run;
        const ok = await save();           // 保存并等 refresh：拿到新 version 再写提案
        if (ok) { setDirtyGate(null); run(); }
        // 保存失败：留在闸里，草稿仍脏，用户可改完再保存或放弃
      }} onDiscardContinue={() => {
        const run = dirtyGate.run; setDirtyGate(null); discard(); run();
      }} onClose={() => setDirtyGate(null)} />}
    </Overlay>
  );
}

// ---- 分组编辑器（全部复用原面板的字段与 testid，只是换了容器）----

function BrandGroup({ form, set, tokens, project, exemplar, savingBrief, onSaveBrief }: {
  form: Fields; set: (p: Partial<Fields>) => void; tokens: Tokens; project: ProjectDto;
  exemplar: ScreenDto | null; savingBrief: boolean; onSaveBrief: () => void;
}) {
  const t = useT(panelsMessages);
  return (
    <div className="space-y-5" data-testid="ds-group-brand">
      {/* 应用简介 */}
      <div className="space-y-1.5">
        <label htmlFor="ds-brief" className="block type-label font-semibold text-text-secondary">{t('design.brief.label')}</label>
        <Textarea id="ds-brief" data-testid="ds-brief" rows={3} value={form.brief} onChange={(e) => set({ brief: e.target.value })} placeholder={t('design.brief.placeholder')} className="resize-y font-normal" />
        <div className="flex justify-end"><Button size="sm" pending={savingBrief} disabled={form.brief.trim() === project.brief.trim()} onClick={onSaveBrief}>{t('design.brief.save')}</Button></div>
      </div>
      {/* 样板屏 */}
      <div className="fill rounded-md px-3 py-2 type-label" data-testid="ds-exemplar">
        <span className="text-text-secondary">{t('design.exemplar.label')}</span>{exemplar ? <><b className="text-text-primary">{exemplar.name}</b> <span className="text-text-secondary">{exemplar.route}</span></> : <span className="text-text-secondary">{t('design.exemplar.none')}</span>}
        <p className="mt-0.5 text-text-secondary">{t('design.exemplar.hint')}</p>
      </div>
      {/* 色板总览（6 列色块，点「颜色」组看明细） */}
      <div>
        <div className="mb-1.5 type-label font-semibold text-text-secondary">{t('wb.brand.swatches')}</div>
        <div className="grid grid-cols-6 gap-1">
          {Object.entries(tokens.colors).map(([k, v]) => <div key={k} title={`${k} ${v}`} className={`h-6 rounded-sm ${SWATCH_EDGE}`} style={{ background: v }} />)}
        </div>
      </div>
    </div>
  );
}

function ColorsGroup({ form, set, tokens, ds }: { form: Fields; set: (p: Partial<Fields>) => void; tokens: Tokens; ds: DesignSystemDto }) {
  const t = useT(panelsMessages);
  return (
    <div className="space-y-5" data-testid="ds-group-colors">
      {/* 种子色 */}
      <div className="space-y-1.5">
        <label htmlFor="ds-seed" className="block type-label font-semibold text-text-secondary">{t('design.seed.label')}</label>
        <div className="flex items-center gap-2">
          <input id="ds-seed" type="color" value={/^#[0-9A-Fa-f]{6}$/.test(form.seed) ? form.seed : '#000000'} onChange={(e) => set({ seed: e.target.value.toUpperCase() })} aria-label={t('design.seed.pick')}
            className="fill h-7.5 w-10 shrink-0 cursor-pointer focus-ring rounded-md p-1 [&::-moz-color-swatch]:rounded-sm [&::-moz-color-swatch]:border-0 [&::-webkit-color-swatch]:rounded-sm [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0" />
          <Input aria-label={t('design.seed.hex')} value={form.seed} onChange={(e) => set({ seed: e.target.value })} className="font-mono" />
        </div>
      </div>
      <PaletteSection tokens={tokens} palette={form.palette} colorMode={form.colorMode} savedColorMode={ds.colorMode} onChange={(next) => set({ palette: next.palette, colorMode: next.colorMode })} />
    </div>
  );
}

function FontGroup({ form, set, fontError, fontUrlError }: { form: Fields; set: (p: Partial<Fields>) => void; fontError: 'invalid' | null; fontUrlError: 'notHttps' | 'missing' | null }) {
  const t = useT(panelsMessages);
  const { font, fontSource, fontUrl } = form;
  return (
    <div className="space-y-5" data-testid="ds-group-font">
      <div className="space-y-1.5">
        <label htmlFor="ds-font" className="block type-label font-semibold text-text-secondary">{t('design.font.label')}</label>
        <Input id="ds-font" data-testid="ds-font" list="ds-font-options" value={font} onChange={(e) => { set({ font: e.target.value }); }}
          placeholder={fontSource === 'system' ? t('design.font.placeholderSystem') : t('design.font.placeholderGoogle')} autoComplete="off" spellCheck={false}
          aria-invalid={!!fontError} aria-describedby={fontError ? 'ds-font-error' : undefined} />
        <datalist id="ds-font-options">{(fontSource === 'system' ? SYSTEM_FONTS : FONTS).map((f) => <option key={f} value={f} />)}</datalist>
        {fontError && <p id="ds-font-error" className="type-label text-error" role="alert">{t(`design.fontError.${fontError}`)}</p>}
      </div>
      <fieldset>
        <legend className="mb-1.5 block type-label font-semibold text-text-secondary">{t('design.fontSource')}</legend>
        <div className="seg h-9 w-full" data-testid="ds-font-source" data-value={fontSource}>
          {FONT_SOURCE_OPTIONS.map((s) => (
            <label key={s} data-state={fontSource === s ? 'checked' : undefined} className={`flex flex-1 basis-0 cursor-pointer items-center justify-center whitespace-nowrap px-1 type-body focus-ring is-field ${fontSource === s ? '' : 'state-layer'}`}>
              <input type="radio" name="font-source" value={s} className="sr-only" checked={fontSource === s} onChange={() => set({ fontSource: s })} />{t(`options.fontSource.${s}.label`)}
            </label>
          ))}
        </div>
        <p className="mt-1.5 type-label text-text-secondary">{t(`options.fontSource.${fontSource}.hint`)}</p>
      </fieldset>
      {fontSource === 'url' && (
        <div className="space-y-1.5">
          <label htmlFor="ds-font-url" className="block type-label font-semibold text-text-secondary">{t('design.fontUrl')}</label>
          <Input id="ds-font-url" data-testid="ds-font-url" value={fontUrl} onChange={(e) => set({ fontUrl: e.target.value })}
            placeholder="https://fonts.bunny.net/css?family=manrope:400,600" inputMode="url" autoComplete="off" spellCheck={false} className="font-mono"
            aria-invalid={!!fontUrlError} aria-describedby={fontUrlError ? 'ds-font-url-error' : undefined} />
          {fontUrlError && <p id="ds-font-url-error" className="type-label text-error" role="alert">{t(`design.fontUrlError.${fontUrlError}`)}</p>}
        </div>
      )}
    </div>
  );
}

function RadiusGroup({ radius, set }: { radius: Fields['radius']; set: (p: Partial<Fields>) => void }) {
  const t = useT(panelsMessages);
  return (
    <fieldset data-testid="ds-group-radius">
      <legend className="mb-1.5 block type-label font-semibold text-text-secondary">{t('design.radius')}</legend>
      <div className="seg h-9 w-full">
        {RADIUS.map((r) => (
          <label key={r.key} data-state={radius === r.key ? 'checked' : undefined} className={`flex flex-1 basis-0 cursor-pointer items-center justify-center type-body focus-ring is-field ${radius === r.key ? '' : 'state-layer'}`}>
            <input type="radio" name="radius" value={r.key} className="sr-only" checked={radius === r.key} onChange={() => set({ radius: r.key })} />{t(`options.radius.${r.key}`)}
          </label>
        ))}
      </div>
      <p className="mt-1.5 type-caption text-text-secondary">{t('wb.radius.hint')}</p>
    </fieldset>
  );
}

function ConventionsGroup({ ds, conventions, onDelete }: { ds: DesignSystemDto; conventions: string[]; onDelete: (i: number) => void }) {
  const t = useT(panelsMessages);
  const tc = useT(commonMessages);
  return (
    <div className="space-y-1.5" data-testid="ds-group-conventions">
      <div className="block type-label font-semibold text-text-secondary">{t('design.conventions.title', { count: conventions.length })}</div>
      {conventions.length === 0 ? <p className="type-label text-text-secondary">{t('design.conventions.empty')}</p> : (
        <ul className="flex flex-col gap-1" data-testid="ds-conventions">
          {conventions.map((c, i) => (
            <li key={i} className="fill flex items-start justify-between gap-2 rounded-md px-2 py-1.5 type-label">
              <span className="min-w-0 flex-1 leading-(--semantic-typography-body-line-height) [overflow-wrap:anywhere]">{c}</span>
              <button type="button" aria-label={t('design.conventions.deleteLabel', { text: c })} onClick={() => onDelete(i)} className="shrink-0 rounded-md px-1 text-text-secondary state-layer focus-ring">{tc('delete')}</button>
            </li>
          ))}
        </ul>
      )}
      <p className="type-caption text-text-secondary">{t('wb.conventions.hint')}</p>
      <span className="sr-only">{ds.version}</span>
    </div>
  );
}

function MdGroup({ md, set }: { md: string; set: (p: Partial<Fields>) => void }) {
  const t = useT(panelsMessages);
  return (
    <div className="space-y-1.5">
      <label htmlFor="ds-md" className="block type-label font-semibold text-text-secondary">{t('design.md')}</label>
      <textarea id="ds-md" value={md} onChange={(e) => set({ md: e.target.value })} rows={18} className="fill w-full resize-y focus-ring rounded-md border border-transparent p-2 font-mono type-label leading-relaxed text-text-primary [overflow-wrap:anywhere]" />
    </div>
  );
}

// ---- 差异预览（沿用 ProposalDialog 的两步形态与全部 testid，扩展为逐项采纳）----
// MERC-135 mode="generate" 产出整套设计系统草案（brief/seedColor/palette/colorMode/font 三件组/radiusScale/designMd/sampleScreen），
// revise 仍是 tokens{}+conventions。normalizeProposal 已把两种形状归一成 GenerateProposal；这里按「项」逐项采纳/舍弃。
// 字段间原子绑定：fontSource+fontUrl 一组、palette+colorMode 一组、designMd 与其内约定节一体；sampleScreen 只展示不写库。

type ProposalItem = {
  /** 采纳状态的键（与 applyProposalToDraft 的 accepted 对齐） */
  key: string;
  /** i18n 键：tr(`wb.proposal.item.${key}`) 的字面量联合，保证 tr() 类型安全 */
  labelKey: `wb.proposal.item.${'brief' | 'seed' | 'palette' | 'colormode' | 'font' | 'fontsrc' | 'radius' | 'md' | 'conventions' | 'sampleScreen'}`;
  /** false = 仅展示不可勾选（sampleScreen） */
  checkable: boolean;
  from: ReactNode;
  to: ReactNode;
};

function WorkbenchProposal({ proposal, ds, briefFrom, busyReason, screenCount, onGuardConfirm, onWrite, onFinish, onClose }: {
  proposal: GenerateProposal; ds: DesignSystemDto; briefFrom: string; busyReason: string | false; screenCount: number;
  /** 应用前的脏草稿闸：有未保存手改时先请用户保存/放弃，再执行传入的 confirm（MERC-136 复审） */
  onGuardConfirm: (run: () => void) => void;
  onWrite: (choice: ProposalWrite) => Promise<boolean>;
  onFinish: (regenerate: boolean, tokensChanged: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const tr = useT(panelsMessages);
  const tc = useT(commonMessages);
  const tokens = ds.tokens as Tokens;
  const existing = parseConventions(ds.designMd);
  const [keep, setKeep] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState<'preview' | 'regenerate'>('preview');
  const [pending, setPending] = useState<'write' | 'skip' | 'regenerate' | null>(null);
  const on = (k: string) => keep[k] !== false;
  const toggle = (k: string) => setKeep((s) => ({ ...s, [k]: !(s[k] !== false) }));

  // ---- 从/to 渲染 ----
  const seedFrom = ds.seedColor, seedTo = proposal.seedColor;
  const fontFrom = tokens.typography.fontFamily, fontTo = proposal.fontFamily;
  const radiusFromKey = RADIUS.find((r) => r.md === tokens.radius.md)?.key ?? 'default';
  const radiusToKey = proposal.radiusScale;
  const fontSrcFrom = tokens.typography.fontSource ?? 'google';
  const fontSrcTo = proposal.fontSource;
  const fontUrlTo = proposal.fontUrl ?? '';
  const palFrom = ds.palette, palTo = proposal.palette ?? null;
  const modeFrom = ds.colorMode, modeTo = proposal.colorMode;
  const mdTo = proposal.designMd;
  const briefTo = proposal.brief;
  const newConventions = proposal.conventions.filter((c) => !existing.includes(c));

  // ---- 逐项列表（顺序即展示顺序；checkable=false 的只展示）----
  const items: ProposalItem[] = [];
  if (briefTo) items.push({ key: 'brief', labelKey: 'wb.proposal.item.brief', checkable: true, from: <span className="whitespace-pre-wrap text-text-secondary [overflow-wrap:anywhere]">{briefFrom || '—'}</span>, to: <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{briefTo}</span> });
  if (seedTo) items.push({ key: 'seed', labelKey: 'wb.proposal.item.seed', checkable: true,
    from: <span className="flex items-center gap-1.5"><span className={`inline-block size-4 rounded-sm ${SWATCH_EDGE}`} style={{ background: seedFrom }} />{seedFrom}</span>,
    to: <span className="flex items-center gap-1.5"><span className={`inline-block size-4 rounded-sm ${SWATCH_EDGE}`} style={{ background: seedTo }} />{seedTo}</span> });
  if (palTo) items.push({ key: 'palette', labelKey: 'wb.proposal.item.palette', checkable: true,
    from: <PaletteSwatches palette={palFrom} mode={modeFrom} />,
    to: <PaletteSwatches palette={palTo} mode={modeTo ?? modeFrom} /> });
  else if (modeTo && modeTo !== modeFrom) items.push({ key: 'colormode', labelKey: 'wb.proposal.item.colormode', checkable: true,
    from: tr(`palette.${modeFrom}`), to: tr(`palette.${modeTo}`) });
  if (fontTo) items.push({ key: 'font', labelKey: 'wb.proposal.item.font', checkable: true, from: fontFrom, to: fontTo });
  if (fontSrcTo) items.push({ key: 'fontsrc', labelKey: 'wb.proposal.item.fontsrc', checkable: true,
    from: <>{tr(`options.fontSource.${fontSrcFrom}.label`)}{fontSrcFrom === 'url' && tokens.typography.fontUrl ? <span className="text-text-secondary"> · {tokens.typography.fontUrl}</span> : null}</>,
    to: <>{tr(`options.fontSource.${fontSrcTo}.label`)}{fontSrcTo === 'url' && fontUrlTo ? <span className="text-text-secondary"> · {fontUrlTo}</span> : null}</> });
  if (radiusToKey) items.push({ key: 'radius', labelKey: 'wb.proposal.item.radius', checkable: true,
    from: tr(`options.radius.${radiusFromKey}`), to: tr(`options.radius.${radiusToKey}`) });
  // DESIGN.md / 约定：generate 给整份 md（含约定节）；revise 只给约定清单
  if (mdTo) items.push({ key: 'md', labelKey: 'wb.proposal.item.md', checkable: true,
    from: <span className="text-text-secondary">{tr('wb.proposal.mdCurrent', { count: existing.length })}</span>,
    to: <span>{tr('wb.proposal.mdNew', { count: parseConventions(mdTo).length })}{newConventions.length ? ` · ${tr('wb.proposal.isNewCount', { count: newConventions.length })}` : ''}</span> });
  else if (proposal.conventions.length || existing.length) items.push({ key: 'conventions', labelKey: 'wb.proposal.item.conventions', checkable: true,
    from: <span className="text-text-secondary">{existing.length ? existing.join(tr('proposal.listSeparator')) : tr('proposal.none')}</span>,
    to: <ConventionsDiff existing={existing} next={proposal.conventions} tr={tr} /> });
  // 样板屏：仅建议展示，不写库（契约）
  if (proposal.sampleScreen && (proposal.sampleScreen.name || proposal.sampleScreen.route)) items.push({ key: 'sampleScreen', labelKey: 'wb.proposal.item.sampleScreen', checkable: false,
    from: <span className="text-text-secondary">—</span>,
    to: <span>{proposal.sampleScreen.name ?? ''}{proposal.sampleScreen.route ? <span className="text-text-secondary"> · {proposal.sampleScreen.route}</span> : null}{proposal.sampleScreen.purpose ? <span className="text-text-secondary"> — {proposal.sampleScreen.purpose}</span> : null}</span> });

  // 项是否存在：on() 默认 true，必须先确认这一项真的出现在 diff 里，避免给不存在的项写库（如空 conventions 被当采纳清空）
  const has = (k: string) => items.some((i) => i.key === k);
  const anyCheckable = items.some((i) => i.checkable);
  const tokensChanged = items.some((i) => i.checkable && on(i.key) && ['seed', 'palette', 'colormode', 'font', 'fontsrc', 'radius'].includes(i.key));
  const nothing = !anyCheckable || items.filter((i) => i.checkable).every((i) => !on(i.key));

  const confirmRef = useRef<HTMLButtonElement>(null);
  const skipRef = useRef<HTMLButtonElement>(null);
  const finishing = useRef(false);
  const finish = async (regenerate: boolean) => {
    if (finishing.current) return;
    finishing.current = true;
    setPending(regenerate ? 'regenerate' : 'skip');
    try { await onFinish(regenerate, tokensChanged); } finally { setPending(null); }
  };
  // 单一路径（MERC-136 复审）：采纳子集一次性 PUT（+brief PATCH），不再另写草稿——写库后 refresh→rebase 会把
  // 未动过的草稿格同步成新值。dirty 时先过闸（保存/放弃）再写，杜绝静默覆盖未保存手改。
  const confirm = async () => {
    setPending('write');
    const w: ProposalWrite = {};
    if (has('conventions') && on('conventions') && !mdTo) w.conventions = proposal.conventions;
    if (has('md') && on('md') && mdTo) w.designMd = mdTo;
    if (has('seed') && on('seed') && seedTo) w.seedColor = seedTo;
    if (has('palette') && on('palette') && palTo) { w.palette = palTo; if (modeTo) w.colorMode = modeTo; }
    else if (has('colormode') && on('colormode') && modeTo) w.colorMode = modeTo;
    if (has('font') && on('font') && fontTo) w.fontFamily = fontTo;
    if (has('fontsrc') && on('fontsrc') && fontSrcTo) { w.fontSource = fontSrcTo; w.fontUrl = fontSrcTo === 'url' ? fontUrlTo : null; }
    if (has('radius') && on('radius') && radiusToKey) w.radiusScale = radiusToKey;
    if (has('brief') && on('brief') && briefTo) w.brief = briefTo;
    const ok = await onWrite(w);
    setPending(null);
    if (!ok) { requestAnimationFrame(() => confirmRef.current?.focus()); return; }
    // generate 改了约定/设计语言 → 给「重生成所有屏」选项；只动 token → 确定性回刷
    const conventionsTouched = (has('md') && on('md') && !!mdTo) || (has('conventions') && on('conventions') && !mdTo && JSON.stringify(proposal.conventions) !== JSON.stringify(existing));
    if (proposal.regenerate && conventionsTouched && screenCount > 0) setStep('regenerate'); else await finish(false);
  };
  const requestConfirm = () => onGuardConfirm(() => void confirm());
  useEffect(() => { if (step === 'regenerate') skipRef.current?.focus(); }, [step]);
  const batches = Math.ceil(screenCount / 20);
  return (
    <div className="shrink-0 border-t border-border-subtle" data-testid="ds-proposal">
      {step === 'preview' ? (
        <div className="max-h-80 space-y-2 overflow-y-auto p-3">
          {proposal.summary && <p className="type-label text-text-secondary">{proposal.summary}</p>}
          {items.length === 0 ? <p className="type-label text-text-secondary">{tr('proposal.none')}</p> : (
            <ul className="flex flex-col gap-1.5">
              {items.map((it) => {
                const checked = it.checkable && on(it.key);
                return (
                  <li key={it.key} className="grid grid-cols-[auto_minmax(4rem,max-content)_1fr_auto] items-start gap-x-2 type-label" data-testid={`ds-proposal-item-${it.key}`}>
                    <span className="pt-0.5">
                      {it.checkable
                        ? <input type="checkbox" checked={checked} onChange={() => toggle(it.key)} aria-label={tr(it.labelKey)} className="size-3.5 accent-(--semantic-color-action-link)" />
                        : <span className="inline-block size-3.5" aria-hidden="true" />}
                    </span>
                    <span className="pt-0.5 text-text-secondary">{tr(it.labelKey)}</span>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate text-text-secondary line-through decoration-text-secondary/40">{it.from}</span>
                      <span className={cn('min-w-0 [overflow-wrap:anywhere]', it.checkable ? (checked ? 'text-text-primary' : 'text-text-secondary') : 'text-text-secondary')}>{it.to}</span>
                    </span>
                    <span className={cn('pt-0.5 type-caption', checked ? 'text-(--semantic-color-action-link)' : 'text-text-secondary')}>
                      {it.checkable ? (checked ? tr('wb.proposal.accept') : tr('wb.proposal.discard')) : tr('wb.proposal.suggestOnly')}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex justify-end gap-2 border-t border-border-subtle pt-2">
            <Button size="sm" onClick={onClose}>{tc('cancel')}</Button>
            <Button ref={confirmRef} size="sm" variant="primary" data-testid="ds-proposal-confirm" pending={pending === 'write'} disabled={nothing} onClick={requestConfirm}>{tr('proposal.confirm')}</Button>
          </div>
        </div>
      ) : (
        <div className="p-3">
          <p className="type-label text-text-secondary">{batches > 1 ? tr('proposal.regenerateBodyBatches', { count: screenCount, batches }) : tr('proposal.regenerateBody', { count: screenCount })}</p>
          {busyReason && <p className="mt-1 text-warning" data-testid="ds-proposal-blocked">{tr('proposal.regenerateBlocked', { reason: busyReason })}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <Button size="sm" ref={skipRef} data-testid="ds-proposal-write-only" pending={pending === 'skip'} disabled={!!pending} onClick={() => void finish(false)}>{tr('proposal.skip')}</Button>
            <Button size="sm" variant="primary" data-testid="ds-proposal-regenerate" pending={pending === 'regenerate'} disabled={!!busyReason || !!pending} onClick={() => void finish(true)}>{tr('proposal.regenerate', { count: screenCount })}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

// 色板 from/to 的紧凑展示：亮/暗两档各一行关键色块（primary/背景/前景）
function PaletteSwatches({ palette, mode }: { palette: Palette | null; mode: ColorMode }) {
  const tr = useT(panelsMessages);
  if (!palette) return <span className="text-text-secondary">—</span>;
  const keys = ['primary', 'background', 'onBackground', 'surface', 'onSurface'] as const;
  const row = (m: ColorMode) => {
    const map = palette[m];
    if (!map) return null;
    return (
      <span key={m} className="flex items-center gap-1">
        <span className="text-text-secondary">{tr(`palette.${m}`)}</span>
        {keys.filter((k) => map[k]).map((k) => (
          <span key={k} title={`${k} ${map[k]}`} className={`inline-block size-3.5 rounded-sm ${SWATCH_EDGE}`} style={{ background: map[k] }} />
        ))}
      </span>
    );
  };
  return <span className="flex flex-col gap-0.5">{(['light', 'dark'] as const).map(row)}</span>;
}

// 约定清单 diff：新增标「新」，将被移除的单独提示（沿用原 ProposalDialog 的 isNew/removing 语义）
function ConventionsDiff({ existing, next, tr }: { existing: string[]; next: string[]; tr: TFn<typeof panelsMessages> }) {
  const added = next.filter((c) => !existing.includes(c));
  const removed = existing.filter((c) => !next.includes(c));
  return (
    <span className="flex flex-col gap-0.5">
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {next.length === 0 ? tr('proposal.none') : next.map((c, i) => (
          <span key={i} className="mr-1">{c}{added.includes(c) && <span className="tint-link ml-1 rounded-sm px-1 type-caption">{tr('proposal.isNew')}</span>}</span>
        ))}
      </span>
      {removed.length > 0 && <span className="type-caption text-text-secondary">{tr('proposal.removing', { list: removed.join(tr('proposal.listSeparator')) })}</span>}
    </span>
  );
}

// ---- 脏草稿闸（MERC-136 复审）：生成 / 应用 AI 提案前，未保存手改须先保存或放弃 ----
// 三选一：保存并继续（写库拿新 version 再执行）/ 放弃改动并继续（草稿回已保存值，无冲突）/ 取消。
function DirtyGateDialog({ gate, saving, onSaveContinue, onDiscardContinue, onClose }: {
  gate: { kind: 'generate' | 'confirm' };
  saving: boolean;
  onSaveContinue: () => void | Promise<void>;
  onDiscardContinue: () => void;
  onClose: () => void;
}) {
  const ref = useModal<HTMLDivElement>(onClose);
  const t = useT(panelsMessages);
  const tc = useT(commonMessages);
  const [busy, setBusy] = useState(false);
  return (
    <Overlay onClose={onClose}>
      <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby="ds-dirtygate-title" data-testid="ds-dirty-gate" tabIndex={-1}
        className="sheet w-full max-w-xs p-5 fade-up outline-none">
        <h2 id="ds-dirtygate-title" className="type-heading3 font-semibold">{t('wb.dirtyGate.title')}</h2>
        <p className="mt-1 type-label text-text-secondary">{t(gate.kind === 'generate' ? 'wb.dirtyGate.bodyGenerate' : 'wb.dirtyGate.bodyConfirm')}</p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button size="sm" onClick={onClose}>{tc('cancel')}</Button>
          <Button size="sm" variant="ghost" data-testid="ds-dirty-gate-discard" disabled={busy} onClick={onDiscardContinue}>{t('wb.dirtyGate.discardAndContinue')}</Button>
          <Button size="sm" variant="primary" data-testid="ds-dirty-gate-save" pending={busy || saving} disabled={busy}
            onClick={async () => { setBusy(true); try { await onSaveContinue(); } finally { setBusy(false); } }}>{t('wb.dirtyGate.saveAndContinue')}</Button>
        </div>
      </div>
    </Overlay>
  );
}

// ---- 保存后问一次「回刷所有屏？」（与原 DesignPanel 的 ApplyAllDialog 相同）----
function ApplyAllDialog({ count, blocked, returnTo, fallback, onConfirm, onClose }: { count: number; blocked: string | false; returnTo: React.RefObject<HTMLButtonElement | null>; fallback: React.RefObject<HTMLButtonElement | null>; onConfirm: () => void; onClose: () => void }) {
  const ref = useModal<HTMLDivElement>(onClose, returnTo, fallback);
  const t = useT(panelsMessages);
  return (
    <Overlay onClose={onClose}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="ds-apply-title" data-testid="ds-apply-ask" tabIndex={-1}
        className="sheet w-full max-w-xs p-5 fade-up outline-none">
        <h2 id="ds-apply-title" className="type-heading3 font-semibold">{t('design.applyAsk.title')}</h2>
        <p className="mt-1 type-label text-text-secondary">{t('design.applyAsk.body', { count })}</p>
        {blocked && <p className="mt-2 type-label text-warning" data-testid="ds-apply-ask-blocked">{t('design.applyBlocked', { reason: blocked })}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" onClick={onClose}>{t('design.applyAsk.later')}</Button>
          <Button size="sm" variant="primary" data-testid="ds-apply-confirm" disabled={!!blocked} onClick={() => { onConfirm(); onClose(); }}>{t('design.applyAsk.confirm', { count })}</Button>
        </div>
      </div>
    </Overlay>
  );
}
