import type { ColorMode, DesignProposalDto, FontSource, Palette } from '@quilt/core/browser';

// ---- MERC-135 generate 模式契约（mode="generate"）----
// 后端把整套设计系统草案平铺在 output.proposal 顶层（revise 模式仍是 tokens{} 嵌套）。
// 这里不动 packages/core 的 DesignProposalDto（那是后端子单的地盘），用一个本地扩展类型 + 归一化适配器：
// generate 形状的字段顶层出现即按 generate 处理，revise 形状原样兼容。
// 独立成纯模块（不引 React），供 DesignWorkbench 与 tests/unit/web 定向单测共用（MERC-136 复审第 3 点）。
export type GenerateProposal = {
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
export function normalizeProposal(raw: DesignProposalDto | null | undefined): GenerateProposal | null {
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

// ---- 勾选子集 → ProposalWrite 组装（纯函数，供 WorkbenchProposal 与定向单测共用）----
// 「项是否存在」用 exists 判（diff 里真出现过才算可写），勾选用 on 判（未动默认采纳）。
// 原子组与冲突合并：
//   - palette+colorMode：palette 采纳时把 colorMode 一起带上；只勾 colorMode（无 palette 项）也写 colorMode
//   - fontSource+fontUrl：fontsrc 采纳时 fontUrl 随源走（非 url 清 null）
//   - designMd 与约定节互斥：有 md 项采纳 designMd，否则采纳约定清单
//   - brief 单独走 PATCH /projects（不进 design-system diff），由 onWrite 上层拆分
export function buildProposalChoice(args: {
  /** diff 中实际出现的项键集合 */
  exists: ReadonlySet<string>;
  /** 用户勾选状态：true=采纳；缺省视为采纳 */
  on: (key: string) => boolean;
  proposal: GenerateProposal;
  /** 已解析的当前约定清单（parseConventions(ds.designMd)），用于算「新约定」判据 */
  existingConventions: readonly string[];
  /** md 项的采纳目标：proposal.designMd 原文（空=不采纳 md） */
  mdTo: string | undefined;
  /** 各项 to 值（与 WorkbenchProposal 渲染同一组派生量） */
  seedTo?: string;
  palTo?: Palette | null;
  modeTo?: ColorMode;
  fontTo?: string;
  fontSrcTo?: FontSource;
  fontUrlTo?: string;
  radiusToKey?: 'sharp' | 'default' | 'round';
  briefTo?: string;
}): { write: ProposalWrite; conventionsTouched: boolean } {
  const { exists, on, proposal, existingConventions, mdTo } = args;
  const has = (k: string) => exists.has(k);
  const write: ProposalWrite = {};
  if (has('conventions') && on('conventions') && !mdTo) write.conventions = proposal.conventions;
  if (has('md') && on('md') && mdTo) write.designMd = mdTo;
  if (has('seed') && on('seed') && args.seedTo) write.seedColor = args.seedTo;
  if (has('palette') && on('palette') && args.palTo) { write.palette = args.palTo; if (args.modeTo) write.colorMode = args.modeTo; }
  else if (has('colormode') && on('colormode') && args.modeTo) write.colorMode = args.modeTo;
  if (has('font') && on('font') && args.fontTo) write.fontFamily = args.fontTo;
  if (has('fontsrc') && on('fontsrc') && args.fontSrcTo) { write.fontSource = args.fontSrcTo; write.fontUrl = args.fontSrcTo === 'url' ? (args.fontUrlTo ?? null) : null; }
  if (has('radius') && on('radius') && args.radiusToKey) write.radiusScale = args.radiusToKey;
  if (has('brief') && on('brief') && args.briefTo) write.brief = args.briefTo;
  const conventionsTouched = (has('md') && on('md') && !!mdTo)
    || (has('conventions') && on('conventions') && !mdTo && JSON.stringify(proposal.conventions) !== JSON.stringify(existingConventions));
  return { write, conventionsTouched };
}
