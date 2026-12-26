// Provider logos bundled locally (no external CDN) from CC Switch's MIT-licensed icon set
// (farion1231/cc-switch: src/icons/extracted/*.svg + the inline OpenCode mark), matching the
// `icon` column CC Switch stores per provider route.
const RAW_ICONS = import.meta.glob('./assets/providers/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const ICONS = new Map<string, string>();
for (const [file, raw] of Object.entries(RAW_ICONS)) {
  const slug = file.slice(file.lastIndexOf('/') + 1).replace(/\.svg$/i, '').toLowerCase();
  ICONS.set(slug, raw);
}

/** Icon slug aliases (semantic vendor keys or CC Switch keys → bundled file slug). */
const ICON_ALIASES: Record<string, string> = {
  anthropic: 'claude',
  google: 'gemini',
  moonshot: 'kimi',
  xiaomi: 'xiaomimimo',
  xai: 'grok',
  chatglm: 'zhipu',
  longcat: 'longcat-color',
  modelscope: 'modelscope-color',
  aihubmix: 'aihubmix-color',
  githubcopilot: 'copilot',
  qianwenai: 'qwen',
  qwencloud: 'qwen',
};

const SCOPED_SVG_CACHE = new Map<string, string>();

/** Scope internal SVG ids (gradients/masks/clips) per icon so multiple inline logos never collide. */
function scopeSvgIds(svg: string, slug: string): string {
  const cached = SCOPED_SVG_CACHE.get(slug);
  if (cached) return cached;
  const ids = new Set<string>();
  svg.replace(/\bid=(["'])([^"']+)\1/g, (_m, _q, id: string) => {
    ids.add(id);
    return _m;
  });
  let out = svg;
  if (ids.size > 0) {
    const prefix = `pi-${slug}-`;
    out = out
      .replace(/\bid=(["'])([^"']+)\1/g, (m, q: string, id: string) => (ids.has(id) ? `id=${q}${prefix}${id}${q}` : m))
      .replace(/url\(#([^)]+)\)/g, (m, id: string) => (ids.has(id) ? `url(#${prefix}${id})` : m))
      .replace(/((?:xlink:)?href)=(["'])#([^"']+)\2/g, (m, attr: string, q: string, id: string) =>
        ids.has(id) ? `${attr}=${q}#${prefix}${id}${q}` : m
      );
  }
  SCOPED_SVG_CACHE.set(slug, out);
  return out;
}

export function resolveProviderIconSlug(provider?: string): string | undefined {
  const raw = (provider || '').trim().toLowerCase();
  if (!raw) return undefined;
  const compact = raw.replace(/[^a-z0-9]/g, '');
  const alias = ICON_ALIASES[raw] || ICON_ALIASES[compact];
  if (alias && ICONS.has(alias)) return alias;
  if (ICONS.has(raw)) return raw;
  if (compact && ICONS.has(compact)) return compact;
  return undefined;
}

/** Inline SVG markup for a provider logo slug, or null when this provider has no bundled icon. */
export function renderProviderIconSvg(provider?: string): { slug: string; svg: string } | null {
  const slug = resolveProviderIconSlug(provider);
  if (!slug) return null;
  const raw = ICONS.get(slug);
  return raw ? { slug, svg: scopeSvgIds(raw, slug) } : null;
}
