export interface ModelBrand {
  /** Semantic model vendor key, e.g. "anthropic", "deepseek", "google". */
  provider: string;
  /** Bundled provider logo slug under web/src/assets/providers (matches CC Switch icon names where possible). */
  icon: string;
}

const MODEL_BRAND_RULES: Array<{ provider: string; icon: string; re: RegExp }> = [
  { provider: 'deepseek', icon: 'deepseek', re: /deepseek/i },
  { provider: 'kimi', icon: 'kimi', re: /kimi|moonshot/i },
  { provider: 'google', icon: 'gemini', re: /gemini/i },
  { provider: 'google', icon: 'gemma', re: /gemma/i },
  { provider: 'anthropic', icon: 'claude', re: /claude|anthropic/i },
  { provider: 'openai', icon: 'openai', re: /(?:^|[^a-z])(?:gpt|chatgpt|openai|codex|o[134](?=$|[^a-z0-9]))/i },
  { provider: 'zhipu', icon: 'zhipu', re: /glm|chatglm|zhipu|z[.-]ai|bigmodel/i },
  { provider: 'qwen', icon: 'qwen', re: /qwen|qwq|tongyi/i },
  { provider: 'minimax', icon: 'minimax', re: /minimax|abab/i },
  { provider: 'xiaomi', icon: 'xiaomimimo', re: /mimo|xiaomi/i },
  { provider: 'xai', icon: 'grok', re: /grok|(?:^|[^a-z])x-?ai(?:$|[^a-z])/i },
  { provider: 'doubao', icon: 'doubao', re: /doubao|bytedance|seed-?[12][._-]?[056]/i },
  { provider: 'tencent', icon: 'hunyuan', re: /hunyuan/i },
  { provider: 'baidu', icon: 'wenxin', re: /ernie|wenxin/i },
  { provider: 'stepfun', icon: 'stepfun', re: /stepfun|step-[0-9]/i },
  { provider: 'lingyiwanwu', icon: 'yi', re: /(?:^|[/_-])yi-|01[.-]ai|lingyiwanwu/i },
  { provider: 'meituan', icon: 'longcat-color', re: /longcat/i },
  { provider: 'mistral', icon: 'mistral', re: /mistral|mixtral|codestral|devstral/i },
  { provider: 'meta', icon: 'meta', re: /llama/i },
  { provider: 'cohere', icon: 'cohere', re: /cohere|command-[ra]/i },
  { provider: 'perplexity', icon: 'perplexity', re: /perplexity|sonar/i },
  { provider: 'nvidia', icon: 'nvidia', re: /nvidia|nemotron/i },
  // Generic Anthropic tier words placed last so multi-vendor names like `glm-4.5-sonnet` match their real vendor first.
  { provider: 'anthropic', icon: 'claude', re: /\b(?:opus|sonnet|haiku|fable)\b/i },
];

/** CC Switch provider icon keys (and friendly aliases) → canonical brand + bundled icon slug. */
const PROVIDER_ICON_ALIASES: Record<string, ModelBrand> = {
  anthropic: { provider: 'anthropic', icon: 'claude' },
  claude: { provider: 'anthropic', icon: 'claude' },
  gemini: { provider: 'google', icon: 'gemini' },
  gemma: { provider: 'google', icon: 'gemma' },
  google: { provider: 'google', icon: 'gemini' },
  moonshot: { provider: 'kimi', icon: 'kimi' },
  xiaomi: { provider: 'xiaomi', icon: 'xiaomimimo' },
  xiaomimimo: { provider: 'xiaomi', icon: 'xiaomimimo' },
  xai: { provider: 'xai', icon: 'grok' },
  grok: { provider: 'xai', icon: 'grok' },
  chatglm: { provider: 'zhipu', icon: 'zhipu' },
  qianwenai: { provider: 'qwen', icon: 'qwen' },
  qwencloud: { provider: 'qwen', icon: 'qwen' },
  longcat: { provider: 'meituan', icon: 'longcat-color' },
  modelscope: { provider: 'modelscope', icon: 'modelscope-color' },
  aihubmix: { provider: 'aihubmix', icon: 'aihubmix-color' },
  githubcopilot: { provider: 'github', icon: 'copilot' },
  hunyuan: { provider: 'tencent', icon: 'hunyuan' },
  wenxin: { provider: 'baidu', icon: 'wenxin' },
  doubao: { provider: 'doubao', icon: 'doubao' },
  zeroone: { provider: 'lingyiwanwu', icon: 'yi' },
};

function normalizeProviderKey(raw?: string): string | undefined {
  const cleaned = (raw || '').trim().toLowerCase();
  if (!cleaned || cleaned.length > 40) return undefined;
  // Custom CC Switch icons are data URLs / file paths — never treat them as brand slugs.
  if (/^(data:|https?:|file:|[a-z]:\\)/.test(cleaned)) return undefined;
  const slug = cleaned.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || undefined;
}

/**
 * Map a real backend model name (e.g. `deepseek-flash[1M]`, `kimi-k3.1-pro`, `gemini-4-argon`)
 * to its vendor + logo slug. Falls back to the CC Switch provider icon when the model name
 * does not identify a known vendor (e.g. an aggregator route publishing custom model ids).
 */
export function detectModelBrand(modelName?: string, fallbackIcon?: string): ModelBrand | undefined {
  const name = (modelName || '').trim();
  if (name) {
    for (const rule of MODEL_BRAND_RULES) {
      if (rule.re.test(name)) return { provider: rule.provider, icon: rule.icon };
    }
  }
  const key = normalizeProviderKey(fallbackIcon);
  if (!key) return undefined;
  const compact = key.replace(/-/g, '');
  return PROVIDER_ICON_ALIASES[key] || PROVIDER_ICON_ALIASES[compact] || { provider: key, icon: key };
}
