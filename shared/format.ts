import type {
  AnswerQuestionPayload,
  ChatMessage,
  ExecutionStep,
  MessageAttachment,
  MessageDeliverable,
  MessageSegment,
  PendingQuestion,
  SessionSummary,
} from './protocol';

export function validateAnswerQuestionPayload(
  pending: Pick<PendingQuestion, 'id' | 'source' | 'questions' | 'approval'>,
  payload: Pick<AnswerQuestionPayload, 'questionId' | 'answers' | 'actionId' | 'text'>
): string | null {
  const qid = typeof payload.questionId === 'string' ? payload.questionId.trim() : '';
  if (qid && qid !== pending.id) return '该问题已更新，请刷新后重试';
  const actionId = typeof payload.actionId === 'string' ? payload.actionId.trim() : '';
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  const rawAnswers = Array.isArray(payload.answers) ? payload.answers : [];
  if (pending.source === 'tool') {
    if (actionId || text) return '回答格式与当前问题不匹配';
    if (rawAnswers.length === 0) return '请先选择或填写答案';
    const validIds = new Set((pending.questions || []).map((q) => q.id));
    const seen = new Set<string>();
    for (const a of rawAnswers) {
      if (!a || typeof a.questionId !== 'string' || !a.questionId.trim()) return '回答格式不正确';
      const aid = a.questionId.trim();
      if (seen.has(aid)) return '回答中存在重复问题';
      seen.add(aid);
      if (validIds.size > 0 && !validIds.has(aid)) return '回答与当前问题不匹配，请刷新后重试';
    }
    return null;
  }
  if (pending.source === 'approval') {
    if (rawAnswers.length > 0) return '回答格式与当前问题不匹配';
    if (!actionId) return '请选择批准或拒绝';
    const allowed = new Set((pending.approval?.options || []).map((o) => o.id));
    if (allowed.size > 0 && !allowed.has(actionId)) return '该选项已失效，请刷新后重试';
    if (text && actionId !== 'deny') return '回答格式与当前问题不匹配';
    return null;
  }
  if (rawAnswers.length > 0) return '回答格式与当前问题不匹配';
  if (!actionId && !text) return '请选择或填写回复内容';
  return null;
}

function clipActivityText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 3))}...`;
}

/**
 * First meaningful line of a thinking chain (strips markdown headings / bold markers),
 * clipped to 140 chars. Shared by all three adapters (as Thinking step title) and the
 * Turn activity list (as the row headline). Empty string when the chain has no text.
 */
export function deriveThinkingHeadline(text: string | undefined): string {
  const firstLine =
    (text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || '';
  const cleaned = firstLine
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\*{1,2}\s*|\s*\*{1,2}$/g, '')
    .trim();
  return clipActivityText(cleaned, 140);
}

/**
 * Turn activity row headline for a thinking step: first line of the chain, falling back to
 * a non-generic step title, then "Thinking". The inline conversation status stays "Thinking".
 */
export function thinkingStepHeadline(step: Pick<ExecutionStep, 'title' | 'detail'>): string {
  const fromDetail = deriveThinkingHeadline(step.detail);
  if (fromDetail) return fromDetail;
  const title = (step.title || '').trim();
  if (title && title.toLowerCase() !== 'thinking') return clipActivityText(title, 140);
  return 'Thinking';
}

/** Internal bookkeeping rows that must never appear as user-facing tool activity. */
export function isVisibleActivityStep(step: Pick<ExecutionStep, 'kind' | 'toolName'>): boolean {
  if (step.kind === 'status') return false;
  const tn = (step.toolName || '').toLowerCase();
  if (tn === 'update_focus' || tn === 'update_steps' || tn === 'update_plan') return false;
  if (tn === 'mcp__ccd_turn__update_plan' || tn === 'todowrite' || tn === 'mcp__ccd_turn__wrap_up') return false;
  // Codex internal bookkeeping / prompt tools: never user-facing tool activity.
  if (
    tn === 'load_workspace_dependencies' ||
    tn === 'update_running_summary' ||
    tn === 'request_user_input' ||
    tn === 'requestuserinput' ||
    tn === 'request_user_input_async' ||
    tn === 'requestuserinputasync'
  ) {
    return false;
  }
  return true;
}

/**
 * One-line current activity shown while an agent is running across Antigravity, Claude Code, and Codex.
 * Surfaces real running tool descriptions and live thinking/reasoning headlines instead of static "Thinking".
 * Pure local formatting of real step data — no extra model calls or quota.
 */
export function formatStepLiveStatus(
  step: Pick<ExecutionStep, 'kind' | 'title' | 'detail' | 'filePath' | 'toolName'> | undefined
): string {
  if (!step) return 'Thinking';
  if (step.kind === 'thinking') {
    const headline = thinkingStepHeadline(step);
    return headline && !/^thinking\.{0,3}$/i.test(headline) ? clipActivityText(headline, 84) : 'Thinking';
  }
  const title = (step.title || '').replace(/\s+/g, ' ').trim();
  const detail = (step.detail || '').replace(/\s+/g, ' ').trim();
  if (step.kind === 'file_edit') {
    let name = basenameFromPath(step.filePath || '');
    if (!name) {
      const m = title.match(/^(?:Edited|Created|Changed|Modified|Updated)\s+(.+)$/i);
      if (m) {
        const parts = m[1].split(/\s*,\s*/).filter(Boolean);
        name = parts.length > 1 ? `${parts[0]} +${parts.length - 1}` : parts[0] || '';
      }
    }
    const verb = /^(?:Created|Creating|Writing)\b/i.test(title) ? 'Writing' : 'Editing';
    return name ? `${verb} ${clipActivityText(name, 52)}` : verb === 'Writing' ? 'Writing file' : 'Editing file';
  }
  if (step.kind === 'file_read') {
    const name = basenameFromPath(step.filePath || '');
    return name ? `Reading ${clipActivityText(name, 52)}` : 'Reading file';
  }
  if (step.kind === 'command') {
    // Claude Bash: `title` is the model-written tool description, `detail` is the raw command.
    if (title && detail && title !== detail) return clipActivityText(title, 96);
    if (title && title.length <= 48) return `Running ${title}`;
    const rawCmd = title || detail;
    if (/\s/.test(rawCmd) || /[\\/]/.test(rawCmd)) {
      const shortCmd = summarizeShellCommandTitle(rawCmd);
      if (shortCmd && shortCmd !== 'command') return `Running ${clipActivityText(shortCmd, 56)}`;
    }
    return 'Running command';
  }
  if (step.kind === 'search') return title ? clipActivityText(title, 64) : 'Searching';
  if (step.kind === 'image_view') return 'Viewing images';
  if (step.kind === 'status') return title || 'Working';
  return title ? clipActivityText(title, 64) : 'Working';
}

/**
 * Resolve the one-line live activity text shown beside the spinner while a turn is running.
 * Keeps any specific liveStatus from the bridge, and upgrades empty/generic "Thinking" using the
 * active assistant turn's latest running step (tool or thinking headline) or update_focus status.
 */
export function resolveLiveActivityText(
  liveStatus: string | undefined,
  activeTurnSteps: ExecutionStep[] | undefined
): string {
  const raw = (liveStatus || '').trim();
  const isGenericThinking = !raw || /^thinking\.{0,3}$/i.test(raw);
  if (!isGenericThinking) return raw;
  if (activeTurnSteps && activeTurnSteps.length > 0) {
    for (let i = activeTurnSteps.length - 1; i >= 0; i--) {
      const s = activeTurnSteps[i];
      if (s.status === 'running' && s.kind !== 'status') {
        const label = formatStepLiveStatus(s);
        if (label && !/^thinking\.{0,3}$/i.test(label)) return label;
      }
    }
    for (let i = activeTurnSteps.length - 1; i >= 0; i--) {
      const s = activeTurnSteps[i];
      if (
        s.kind === 'status' &&
        s.title &&
        !/^thinking\.{0,3}$/i.test(s.title.trim()) &&
        !/^任务进度\b/.test(s.title.trim())
      ) {
        return clipActivityText(s.title, 84);
      }
    }
  }
  return raw || 'Thinking';
}

/** Single-row label for a tool step inside an expanded Turn activity list / single-step strip. */
export function formatActivityStepLabel(
  step: Pick<ExecutionStep, 'kind' | 'title' | 'detail' | 'filePath' | 'toolName' | 'added' | 'removed'>
): string {
  const title = (step.title || '').replace(/\s+/g, ' ').trim();
  const detail = (step.detail || '').replace(/\s+/g, ' ').trim();
  if (step.kind === 'command') {
    if (title && detail && title !== detail) return clipActivityText(title, 104);
    if (title) return clipActivityText(title, 104);
    return 'Ran command';
  }
  if (step.kind === 'file_edit') {
    const base = basenameFromPath(step.filePath || '') || title.replace(/^(?:Edited|Created|Changed|Modified|Updated)\s+/i, '');
    const verb = /^(?:Created|Writing)\b/i.test(title) ? 'Created' : 'Edited';
    const stats = step.added !== undefined || step.removed !== undefined ? ` +${step.added || 0} -${step.removed || 0}` : '';
    return `${verb} ${clipActivityText(base || 'file', 64)}${stats}`;
  }
  if (step.kind === 'file_read') {
    const base = basenameFromPath(step.filePath || '');
    if (base) return `Viewed ${clipActivityText(base, 64)}`;
    return title || 'Viewed file';
  }
  if (step.kind === 'search') return title ? clipActivityText(title, 96) : 'Searched';
  if (step.kind === 'image_view') return title ? clipActivityText(title, 96) : 'Viewed images';
  return title ? clipActivityText(title, 96) : step.toolName || 'Used tool';
}

/** Extract the skill name from a Codex SKILL.md path (`.../skills/<name>/SKILL.md`). */
export function codexSkillNameFromPath(filePath: string | undefined): string {
  if (!filePath) return '';
  const m = filePath.match(/(?:^|[\\/])skills[\\/](?:.*[\\/])?([^\\/]+)[\\/]SKILL\.md$/i);
  if (!m) return '';
  const raw = m[1].replace(/[._-]+/g, ' ').trim();
  if (!raw) return '';
  return raw
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

/** True for Codex "load skill" reads (`SKILL.md` under a skills directory) — summarized as loaded tools. */
export function isCodexSkillStep(
  step: Pick<ExecutionStep, 'kind' | 'toolName' | 'filePath'>
): boolean {
  if (step.kind !== 'file_read') return false;
  if ((step.toolName || '').toLowerCase() === 'load_skill') return true;
  return Boolean(codexSkillNameFromPath(step.filePath));
}

export type CodexActivityIconKind = 'images' | 'edit' | 'search' | 'command' | 'file' | 'tool';

/** Picks the leading icon for a Codex desktop-style tool activity group header. */
export function codexActivityGroupIconKind(
  steps: Array<Pick<ExecutionStep, 'kind' | 'toolName' | 'filePath'>>
): CodexActivityIconKind {
  const visible = steps.filter((s) => isVisibleActivityStep(s) && s.kind !== 'thinking');
  if (visible.length === 0) return 'tool';
  if (visible.some((s) => s.kind === 'image_view')) return 'images';
  if (visible.some((s) => s.kind === 'file_edit')) return 'edit';
  if (visible.every((s) => s.kind === 'search')) return 'search';
  if (visible.every((s) => s.kind === 'command')) return 'command';
  if (visible.every((s) => s.kind === 'file_read')) {
    return visible.some((s) => isCodexSkillStep(s)) ? 'tool' : 'file';
  }
  return 'tool';
}

export interface ClassifiedCodexShellCommand {
  kind: 'file_read' | 'search' | 'command';
  toolName?: string;
  title: string;
  filePath?: string;
}

/**
 * Strip leading Windows/PowerShell boilerplate statements (`[Console]::OutputEncoding=...`,
 * `$env:PYTHON...=...`, `chcp 65001`, `$ErrorActionPreference=...`, `Set-Location ...`) so
 * the meaningful command stays visible on narrow mobile rows and can be classified accurately.
 */
export function stripPowerShellBoilerplate(raw: string): string {
  let s = (raw || '').trim();
  if (!s) return '';
  // Unwrap outer `powershell.exe -NoProfile -Command "..."` / `pwsh -Command "..."` / `cmd /c ...` if still present.
  const psWrap = s.match(/^(?:['"][^'"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?['"]?\s+(?:-[A-Za-z]+\s+)*-Command\s+(.+)$/is);
  if (psWrap && psWrap[1]) {
    let inner = psWrap[1].trim();
    if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
      inner = inner.slice(1, -1).trim();
    }
    if (inner) s = inner;
  } else {
    const cmdWrap = s.match(/^(?:['"][^'"]*[\\/])?cmd(?:\.exe)?['"]?\s+\/c\s+(.+)$/is);
    if (cmdWrap && cmdWrap[1]) s = cmdWrap[1].trim();
  }
  // Loop up to 8 boilerplate leading statements separated by `;` or newline.
  for (let i = 0; i < 8; i++) {
    const m = s.match(
      /^(?:\[(?:System\.)?Console\]::(?:Output|Input)Encoding\s*=[^;\r\n]+|\$OutputEncoding\s*=[^;\r\n]+|\$ErrorActionPreference\s*=[^;\r\n]+|\$ProgressPreference\s*=[^;\r\n]+|\$env:(?:PYTHON[A-Z0-9_]*|NODE_[A-Z0-9_]*|LANG|LC_ALL|NO_COLOR|FORCE_COLOR|PAGER|GIT_PAGER)\s*=[^;\r\n]+|chcp\s+\d+(?:\s*>\s*\$null|\s*>\s*nul)?|(?:Set-Location|sl|cd)\s+(?:-(?:LiteralPath|Path)\s+)?(?:'[^']*'|"[^"]*"|[^\s;&|\r\n]+))\s*(?:;|\r?\n)+\s*/i
    );
    if (!m) break;
    const rest = s.slice(m[0].length).trim();
    if (!rest) break;
    s = rest;
  }
  return s;
}

/** Shorten noisy WindowsApps runtime binary paths inside a command for human-readable titles. */
function shortenRuntimeBinaries(cmd: string): string {
  return cmd
    .replace(/&\s*['"][^'"]*[\\/](python\d*(?:\.\d+)?|node|pwsh|powershell|rg|git|npm|npx)(?:\.exe)?['"]/gi, '$1')
    .replace(/['"][a-z]:\\Program Files\\WindowsApps\\[^'"]*[\\/](python\d*(?:\.\d+)?|node|pwsh|powershell|rg|git|npm|npx)(?:\.exe)?['"]/gi, '$1')
    .replace(/^\s*&\s+/, '')
    .trim();
}

/** Extract a concise human-readable short title from a raw shell/PowerShell command. */
export function summarizeShellCommandTitle(raw: string): string {
  const stripped = stripPowerShellBoilerplate(raw);
  if (!stripped) return 'command';
  // PowerShell here-string piped to python / node: `@'\n...\n'@ | python -`
  if (/^@['"]/.test(stripped)) {
    const pipeMatch = stripped.match(/['"]@\s*\|\s*(?:&\s*)?(?:['"][^'"]*[\\/])?(python\d*|py|node|pwsh|bash|sh)(?:\.exe)?\b/i);
    if (pipeMatch) return `${pipeMatch[1].toLowerCase()} script`;
    return 'script';
  }
  // Base64-written temp script or FromBase64String executed by node/python/powershell
  if (/\[(?:System\.)?IO\.File\]::WriteAll(?:Bytes|Text)\b|FromBase64String\b/i.test(stripped)) {
    const fileMatch = stripped.match(/['"]([^'"\\/\r\n]+\.(?:m?js|cjs|ts|py|ps1|sh))['"]/i);
    const runnerMatch = stripped.match(/(?:^|[;&\s\\/])(node|python\d*|pwsh|powershell)(?:\.exe)?\b/i);
    if (runnerMatch && fileMatch) return clipActivityText(`${runnerMatch[1].toLowerCase()} ${fileMatch[1]}`, 72);
    if (fileMatch) return clipActivityText(`Run ${fileMatch[1]}`, 72);
    if (runnerMatch) return `${runnerMatch[1].toLowerCase()} script`;
    return 'Run script';
  }
  // Inline `python -c "..."` / `node -e "..."`
  const cleaned = shortenRuntimeBinaries(stripped);
  const firstLine = cleaned.split(/\r?\n/)[0]?.trim() || cleaned;
  const inlineCodeMatch = firstLine.match(/^(python\d*|py|node)\s+(?:-c|-e|--eval)\s+/i);
  if (inlineCodeMatch) {
    const runner = inlineCodeMatch[1].toLowerCase();
    // Look for a referenced filename in the body to make the label informative.
    const refFile = cleaned.match(/['"]([^'"\r\n]{1,120}\.(?:pptx?|docx?|xlsx?|csv|pdf|json|md|html|py|ts|tsx|js|mjs|sqlite|png|jpe?g))['"]/i);
    if (refFile) return clipActivityText(`${runner} (${basenameFromPath(refFile[1])})`, 72);
    return `${runner} script`;
  }
  return clipActivityText(firstLine.replace(/\s+/g, ' '), 72);
}

const MUTATING_OR_COMPLEX_RE =
  /\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item|Clear-Content|WriteAllText|WriteAllBytes|Invoke-Expression|iex|Invoke-WebRequest|Invoke-RestMethod|Start-Process|ForEach-Object|rm|del|ri|rd|mv|cp|mkdir|rmdir|touch|sed\s+-i|tee|curl|wget|wrangler|git\s+(?:add|commit|push|checkout|reset|rebase|merge|apply|stash)|npm|npx|pnpm|yarn|pip|uv|cargo|pytest|vitest|tsc|python\d*|py|node)\b/i;

const READONLY_PIPE_STAGE_RE =
  /^(?:Select-Object|select|Select-String|sls|Sort-Object|sort|Measure-Object|measure|Format-Table|ft|Format-List|fl|Where-Object|where|\?|Out-String|ConvertTo-Json|head|tail|wc|findstr|more|uniq|tr|cut)\b/i;

function hasFileRedirect(cmd: string): boolean {
  // Ignore harmless stderr-to-null / stderr-to-stdout redirects like `2>$null`, `2>nul`, `2>&1`, `*>$null`.
  const withoutSafe = cmd.replace(/(?:[0-9*]|2)>\s*(?:\$null|\/dev\/null|nul|&1)\b/gi, '');
  // Catch `>file`, `>>file`, `1>file`, `2>file`, `*>file` (excluding `->` or `=>` operators).
  return /(?:^|[^-=])>{1,2}\s*[^\s&]/.test(withoutSafe);
}

function hasUnsafeShellChaining(cmd: string): boolean {
  // Strip single/double-quoted strings so `;` or `|` inside search patterns don't false-trigger.
  const unquoted = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  if (/[;&`]|\$\(/.test(unquoted)) return true;
  if (unquoted.includes('||')) return true;
  if (unquoted.includes('|')) {
    const stages = unquoted.split('|').slice(1);
    for (const st of stages) {
      const trimmed = st.trim();
      if (!trimmed || !READONLY_PIPE_STAGE_RE.test(trimmed)) return true;
    }
  }
  return false;
}

function extractFirstPathArg(rest: string): string {
  const s = rest.trim();
  if (!s) return '';
  // Skip known flags with values like `-Encoding UTF8`, `-TotalCount 80`, `-First 50`, `-Tail 40`, `-Depth 2`, `-Filter *.md`
  let cursor = s;
  for (let i = 0; i < 8; i++) {
    const flagWithVal = cursor.match(/^-(?:Encoding|TotalCount|Head|Tail|ReadCount|Delimiter|Depth|Filter|Include|Exclude|First|Last|Skip)\s+(?:'[^']*'|"[^"]*"|[^\s|;]+)\s*/i);
    if (flagWithVal) {
      cursor = cursor.slice(flagWithVal[0].length).trim();
      continue;
    }
    const boolFlag = cursor.match(/^-(?:Raw|Force|Recurse|File|Directory|Name|Wait|LiteralPath|Path|n|l|i|F|q|s|a|la|lh|al|1)\b\s*/i);
    if (boolFlag) {
      cursor = cursor.slice(boolFlag[0].length).trim();
      continue;
    }
    break;
  }
  const quoted = cursor.match(/^'([^'\r\n]+)'|^"([^"\r\n]+)"/);
  if (quoted) {
    const val = (quoted[1] || quoted[2] || '').trim();
    if (!val || /^[\($\[]/.test(val) || /\$\(|Join-Path/i.test(val)) return '';
    return val;
  }
  const bare = cursor.match(/^([^\s|;'"`<>]+)/);
  if (bare && !bare[1].startsWith('-') && !bare[1].startsWith('$') && !/^[\(\[]/.test(bare[1]) && !/\$\(|Join-Path/i.test(bare[1])) {
    return bare[1].trim();
  }
  return '';
}

/**
 * Fallback Windows/PowerShell command classifier for Codex `commandExecution` items whose
 * server-side `commandActions` returned `{ type: 'unknown' }` (97%+ of PowerShell commands on Windows).
 * Only promotes clearly read-only file reads / searches / directory listings; everything else
 * remains `kind: 'command'` with a clean short title instead of raw escaped PowerShell noise.
 */
export function classifyCodexShellCommand(rawCmd: string): ClassifiedCodexShellCommand {
  const stripped = stripPowerShellBoilerplate(rawCmd);
  if (!stripped) return { kind: 'command', title: 'command' };
  const singleLine = stripped.replace(/\r?\n/g, ' ').trim();
  const isReadOnlyCandidate =
    !stripped.includes('\n') &&
    !/^@['"]/.test(stripped) &&
    !MUTATING_OR_COMPLEX_RE.test(singleLine) &&
    !hasFileRedirect(singleLine) &&
    !hasUnsafeShellChaining(singleLine);

  if (isReadOnlyCandidate) {
    // 1. File reads: Get-Content / gc / cat / type / head / tail
    const readMatch = singleLine.match(/^(?:Get-Content|gc|cat|type|head|tail)\b(.*)$/i);
    if (readMatch) {
      const target = extractFirstPathArg(readMatch[1] || '');
      if (target && !/[*?]/.test(target)) {
        const skill = codexSkillNameFromPath(target);
        if (skill) {
          return { kind: 'file_read', toolName: 'load_skill', filePath: target, title: `Read ${skill} skill` };
        }
        const base = basenameFromPath(target) || target;
        return { kind: 'file_read', toolName: 'read_file', filePath: target, title: base };
      }
    }

    // 2. File/content searches: rg / grep / Select-String / sls / findstr
    const searchMatch = singleLine.match(/^(?:rg|grep|Select-String|sls|findstr)\b(.*)$/i);
    if (searchMatch) {
      const rest = (searchMatch[1] || '').trim();
      if (/^rg\b/i.test(singleLine) && /(?:^|\s)--files(?:\s|$)/i.test(rest) && !/(?:^|\s)-e\s/.test(rest)) {
        const dir = extractFirstPathArg(rest.replace(/--files/gi, ''));
        const base = dir ? basenameFromPath(dir) : '';
        return { kind: 'search', toolName: 'list_files', title: base ? `Listed files in ${base}` : 'Listed files' };
      }
      const patMatch =
        rest.match(/(?:-Pattern|-e|--regexp)\s+(?:'([^']+)'|"([^"]+)"|([^\s|;]+))/i) ||
        rest.match(/(?:^|\s)(?:'([^']+)'|"([^"]+)")/);
      const pattern = (patMatch?.[1] || patMatch?.[2] || patMatch?.[3] || '').trim();
      return {
        kind: 'search',
        toolName: 'search_files',
        title: pattern ? `Search ${clipActivityText(pattern, 60)}` : 'Search files',
      };
    }

    // 3. Directory listings: Get-ChildItem / gci / ls / dir / tree / fd
    const listMatch = singleLine.match(/^(?:Get-ChildItem|gci|ls|dir|tree|fd)\b(.*)$/i);
    if (listMatch) {
      const rest = (listMatch[1] || '').split(/[|;]/)[0] || '';
      const dir = extractFirstPathArg(rest);
      const base = dir && dir !== '.' && dir !== './' ? basenameFromPath(dir) : '';
      return {
        kind: 'search',
        toolName: 'list_files',
        title: base ? `Listed files in ${base}` : 'Listed files',
      };
    }
  }

  return { kind: 'command', title: summarizeShellCommandTitle(stripped) };
}

/** Single tool row label inside an expanded Codex activity group (mirrors Codex desktop wording). */
export function formatCodexToolRowLabel(
  step: Pick<
    ExecutionStep,
    'kind' | 'title' | 'detail' | 'filePath' | 'toolName' | 'status' | 'added' | 'removed' | 'itemCount' | 'attachments'
  >
): string {
  const title = (step.title || '').replace(/\s+/g, ' ').trim();
  const detail = (step.detail || '').replace(/\s+/g, ' ').trim();
  if (step.kind === 'file_read') {
    if (isCodexSkillStep(step)) {
      if (/^read\b/i.test(title)) return clipActivityText(title, 160);
      const skill = codexSkillNameFromPath(step.filePath) || title || basenameFromPath(step.filePath || '');
      return clipActivityText(skill ? `Read ${skill} skill` : 'Read skill', 160);
    }
    if (/^read\b/i.test(title)) return clipActivityText(title, 160);
    const base = title || basenameFromPath(step.filePath || '') || detail;
    return clipActivityText(base ? `Read ${base}` : 'Read a file', 160);
  }
  if (step.kind === 'command') {
    const cmd = clipActivityText(title || detail || 'command', 140);
    const failed = step.status === 'error';
    const running = step.status === 'running';
    const prefix = failed ? 'Command failed' : running ? 'Running' : 'Ran';
    return failed ? `${prefix} (${cmd})` : `${prefix} ${cmd}`;
  }
  if (step.kind === 'search') {
    const tn = (step.toolName || '').toLowerCase();
    if (tn === 'web_search') {
      if (/^(?:searched the web|opened|found)\b/i.test(title)) return clipActivityText(title, 240);
      const query = detail || title.replace(/^Search:\s*/i, '');
      return clipActivityText(query ? `Searched the web: ${query}` : 'Searched the web', 240);
    }
    if (tn === 'list_files') {
      if (/^list(?:ed)?\b/i.test(title)) return clipActivityText(title.replace(/^List\b/i, 'Listed'), 160);
      return clipActivityText(title || 'Listed files', 160);
    }
    return clipActivityText(title || (detail ? `Searched files: ${detail}` : 'Searched'), 240);
  }
  if (step.kind === 'file_edit') {
    const base = title || `${basenameFromPath(step.filePath || '') || 'file'}`;
    return clipActivityText(/^(?:Edited|Created|Deleted|Changed|Modified|Updated)\b/i.test(base) ? base : `Edited ${base}`, 160);
  }
  if (step.kind === 'image_view') {
    if (title) return clipActivityText(title, 160);
    const count = step.itemCount ?? step.attachments?.length ?? 0;
    return formatCodexViewedImagesLabel(count);
  }
  return clipActivityText(title || step.toolName || 'Used tool', 200);
}

export function formatCodexViewedImagesLabel(count: number): string {
  const n = Math.max(0, Math.floor(count));
  return `Viewed ${n} image${n === 1 ? '' : 's'}`;
}

/**
 * Codex desktop-style activity group heading: category counts ordered like Codex Desktop
 * ("Loaded 2 tools, read a file, ran 4 commands" / "Edited 2 files, ran 9 commands, searched the web 2 times").
 * Thinking / hidden bookkeeping rows are ignored; images are rendered as their own gallery group.
 */
export function summarizeCodexActivitySteps(steps: ExecutionStep[]): { text: string; count: number } {
  const baseVisible = steps.filter(
    (s) => isVisibleActivityStep(s) && s.kind !== 'thinking' && s.kind !== 'image_view'
  );
  const rollupSteps = baseVisible.filter(isActivityRollupStep);
  const visible = baseVisible.filter((s) => !isActivityRollupStep(s));
  const rollupText = rollupSteps
    .map((s) => (s.title || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(', ');
  const combineWithRollup = (text: string, count: number): { text: string; count: number } => {
    if (!rollupText) return { text, count };
    if (!text) return { text: rollupText, count: rollupSteps.length };
    const lower = text.charAt(0).toLowerCase() + text.slice(1);
    return { text: `${rollupText}, ${lower}`, count: count + rollupSteps.length };
  };
  if (visible.length === 0) return combineWithRollup('', 0);
  if (visible.length === 1) {
    const only = visible[0];
    if (only.kind === 'command') {
      const shortCmd = summarizeShellCommandTitle(only.title || only.detail || '');
      const compactStep = shortCmd && shortCmd !== 'command' ? { ...only, title: shortCmd } : only;
      return combineWithRollup(formatCodexToolRowLabel(compactStep), 1);
    }
    return combineWithRollup(formatCodexToolRowLabel(only), 1);
  }
  let loadedToolCount = 0;
  let toolCalls = 0;
  let editedPaths = new Set<string>();
  let readPaths = new Set<string>();
  let searches = 0;
  let listFiles = 0;
  let commands = 0;
  let webSearches = 0;
  let others = 0;
  const loadedPaths = new Set<string>();
  for (const s of visible) {
    const tn = (s.toolName || '').toLowerCase();
    if (s.kind === 'file_read') {
      const key = (s.filePath || s.title || '').toLowerCase();
      if (isCodexSkillStep(s)) loadedPaths.add(key || s.title);
      else readPaths.add(key || s.title);
    } else if (s.kind === 'file_edit') {
      editedPaths.add((s.filePath || s.title || '').toLowerCase());
    } else if (s.kind === 'command') {
      commands++;
    } else if (s.kind === 'search') {
      if (tn === 'web_search') webSearches++;
      else if (tn === 'list_files') listFiles++;
      else searches++;
    } else if (s.kind === 'tool') {
      if (tn === 'subagent' || tn === 'collab') others++;
      else toolCalls++;
    } else {
      others++;
    }
  }
  loadedToolCount = loadedPaths.size;
  const editedCount = new Set([...editedPaths].filter(Boolean)).size;
  const readCount = new Set([...readPaths].filter(Boolean)).size;
  const parts: Array<{ leading: string; following: string }> = [];
  if (loadedToolCount > 0) {
    parts.push({
      leading: loadedToolCount === 1 ? 'Loaded a tool' : `Loaded ${loadedToolCount} tools`,
      following: loadedToolCount === 1 ? 'loaded a tool' : `loaded ${loadedToolCount} tools`,
    });
  }
  if (toolCalls + others > 0) {
    const n = toolCalls + others;
    parts.push({
      leading: n === 1 ? 'Called a tool' : `Made ${n} tool calls`,
      following: n === 1 ? 'called a tool' : `made ${n} tool calls`,
    });
  }
  if (editedCount > 0) {
    parts.push({
      leading: editedCount === 1 ? 'Edited a file' : `Edited ${editedCount} files`,
      following: editedCount === 1 ? 'edited a file' : `edited ${editedCount} files`,
    });
  }
  if (readCount > 0) {
    parts.push({
      leading: readCount === 1 ? 'Read a file' : `Read ${readCount} files`,
      following: readCount === 1 ? 'read a file' : `read ${readCount} files`,
    });
  }
  if (searches > 0) {
    parts.push({
      leading: searches === 1 ? 'Searched files' : `Searched files ${searches} times`,
      following: searches === 1 ? 'searched files' : `searched files ${searches} times`,
    });
  }
  if (listFiles > 0) {
    parts.push({
      leading: listFiles === 1 ? 'Listed files' : `Listed files ${listFiles} times`,
      following: listFiles === 1 ? 'listed files' : `listed files ${listFiles} times`,
    });
  }
  if (commands > 0) {
    parts.push({
      leading: commands === 1 ? 'Ran a command' : `Ran ${commands} commands`,
      following: commands === 1 ? 'ran a command' : `ran ${commands} commands`,
    });
  }
  if (webSearches > 0) {
    parts.push({
      leading: webSearches === 1 ? 'Searched the web' : `Searched the web ${webSearches} times`,
      following: webSearches === 1 ? 'searched the web' : `searched the web ${webSearches} times`,
    });
  }
  if (parts.length === 0) return combineWithRollup('', 0);
  const text = parts.map((p, i) => (i === 0 ? p.leading : p.following)).join(', ');
  return combineWithRollup(text, visible.length);
}

/**
 * Compact desktop-style strip text summarizing the tool calls between two assistant text blocks,
 * e.g. "Ran 2 commands, read 2 files" / "Edited hub-do.ts +18 -111". Thinking rows are omitted
 * (they stay collapsible inside Turn activity). Returns '' when there is nothing visible to show.
 */
export const ACTIVITY_ROLLUP_TOOL_NAME = 'activity_summary';

/** Synthetic step created by bridge transport trimming; its title is already a summarized activity row. */
export function isActivityRollupStep(step: Pick<ExecutionStep, 'kind' | 'toolName'>): boolean {
  return step.kind !== 'thinking' && (step.toolName || '').toLowerCase() === ACTIVITY_ROLLUP_TOOL_NAME;
}

/**
 * Compact desktop-style strip text summarizing the tool calls between two assistant text blocks,
 * e.g. "Ran 2 commands, read 2 files" / "Edited hub-do.ts +18 -111". Thinking rows are omitted
 * (they stay collapsible inside Turn activity). Returns '' when there is nothing visible to show.
 */
export function summarizeActivitySteps(steps: ExecutionStep[]): { text: string; count: number } {
  const nonThinking = steps.filter((s) => isVisibleActivityStep(s) && s.kind !== 'thinking');
  const rollups = nonThinking.filter(isActivityRollupStep);
  const visible = nonThinking.filter((s) => !isActivityRollupStep(s));
  const rollupText = rollups
    .map((s) => (s.title || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' · ');
  if (visible.length === 0) {
    return rollupText ? { text: rollupText, count: rollups.length } : { text: '', count: 0 };
  }
  const combineWithRollup = (text: string): string => {
    if (!rollupText) return text;
    const lower = text.charAt(0).toLowerCase() + text.slice(1);
    return `${rollupText}, ${lower}`;
  };
  const totalCount = visible.length + rollups.length;
  const failed = visible.filter((s) => s.status === 'error').length;
  if (visible.length === 1) {
    let text = formatActivityStepLabel(visible[0]);
    if (failed > 0) text += ` · ${failed} failed`;
    return { text: combineWithRollup(text), count: totalCount };
  }
  let subagents = 0;
  let subagentMsgs = 0;
  let commands = 0;
  let reads = 0;
  let searches = 0;
  let others = 0;
  const edits: ExecutionStep[] = [];
  for (const s of visible) {
    const tn = (s.toolName || '').toLowerCase();
    if (tn === 'subagent_message') subagentMsgs++;
    else if (tn === 'agent' || tn === 'task' || tn === 'invoke_subagent' || tn === 'subagent' || tn === 'collab') subagents++;
    else if (s.kind === 'command') commands++;
    else if (s.kind === 'file_read') reads++;
    else if (s.kind === 'file_edit') edits.push(s);
    else if (s.kind === 'search') searches++;
    else others++;
  }
  const parts: string[] = [];
  if (subagents > 0) parts.push(`ran ${subagents} subagent${subagents === 1 ? '' : 's'}`);
  if (subagentMsgs > 0) parts.push(`received ${subagentMsgs} subagent message${subagentMsgs === 1 ? '' : 's'}`);
  if (commands > 0) parts.push(`ran ${commands} command${commands === 1 ? '' : 's'}`);
  if (reads > 0) parts.push(`read ${reads} file${reads === 1 ? '' : 's'}`);
  if (edits.length > 0) {
    const paths = new Set(edits.map((e) => (e.filePath || e.title || '').toLowerCase()));
    if (edits.length === 1) {
      parts.push(formatActivityStepLabel(edits[0]).replace(/^Edited\s+/, 'edited '));
    } else if (paths.size === 1) {
      const first = edits[0];
      const base = basenameFromPath(first.filePath || '') || first.title.replace(/^(?:Edited|Created)\s+/i, '');
      const added = edits.reduce((a, e) => a + (e.added || 0), 0);
      const removed = edits.reduce((a, e) => a + (e.removed || 0), 0);
      const stats = added || removed ? ` +${added} -${removed}` : '';
      parts.push(`edited ${clipActivityText(base || 'file', 64)}${stats}`);
    } else {
      parts.push(`edited ${edits.length} files`);
    }
  }
  if (searches > 0) parts.push(`searched ${searches} time${searches === 1 ? '' : 's'}`);
  if (others > 0) parts.push(`used ${others} tool${others === 1 ? '' : 's'}`);
  let text = parts.join(', ');
  if (text) text = text.charAt(0).toUpperCase() + text.slice(1);
  if (failed > 0) text += ` · ${failed} failed`;
  return { text: combineWithRollup(text), count: totalCount };
}

export interface StepImageAttachmentEntry {
  stepId: string;
  attIdx: number;
  name?: string;
  mimeType: string;
  sizeBytes?: number;
  thumbSrc: string;
  fullSrc: string;
}

/** Flatten image attachments carried by tool steps (shared by chat timeline, Steps drawer and lightbox). */
export function collectStepImageAttachments(steps: ExecutionStep[] | undefined): StepImageAttachmentEntry[] {
  const out: StepImageAttachmentEntry[] = [];
  for (const step of steps || []) {
    const atts = step.attachments;
    if (!atts || atts.length === 0) continue;
    atts.forEach((att, attIdx) => {
      if (att.kind !== 'image') return;
      const fullSrc = att.fullUrl || att.dataUrl || att.thumbUrl;
      const thumbSrc = att.thumbUrl || att.dataUrl || att.fullUrl;
      if (!fullSrc || !thumbSrc) return;
      out.push({
        stepId: step.id,
        attIdx,
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        thumbSrc,
        fullSrc,
      });
    });
  }
  return out;
}

export interface CodexParsedMessageBlock {
  type: 'text' | 'image';
  /** Text block content (type === 'text'). */
  text?: string;
  /** Image alt text / local source / verbatim markdown (type === 'image'). */
  alt?: string;
  src?: string;
  raw?: string;
}

export interface ParsedCodexAgentMessage {
  blocks: CodexParsedMessageBlock[];
  /** Output files cited by the message (Codex Desktop renders these as file cards under the reply). */
  deliverables: MessageDeliverable[];
}

const CODEX_FILE_CITATION_RE = /:codex-file-citation\{([^}\r\n]*)\}/g;
const CODEX_ANY_DIRECTIVE_RE = /:codex-[a-z0-9-]+\{[^}\r\n]*\}/gi;
const CODEX_RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const CODEX_BLOCK_IMAGE_RE = /^\s*!\[([^\]]*)\]\((<[^>\r\n]+>|.+)\)\s*$/;

function parseCodexDirectiveAttrs(attrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of attrs.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

function normalizeCodexCitationPath(raw: string): string {
  let p = (raw || '').trim();
  if (!p) return '';
  if (p.startsWith('<') && p.endsWith('>')) p = p.slice(1, -1).trim();
  if (!p) return '';
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\//i, '');
    if (/^\/+[a-zA-Z]:/.test(p)) p = p.replace(/^\/+/, '');
  }
  // Codex paths are usually plain, but some runs percent-encode `&`/spaces/Chinese; decode when valid.
  try {
    const decoded = decodeURIComponent(p);
    if (decoded) p = decoded;
  } catch {
    // keep raw when percent encoding is malformed
  }
  const isDriveAbs = /^[a-zA-Z]:[\\/]/.test(p);
  const isPosixAbs = /^\/[^/]/.test(p) && !p.startsWith('//');
  if (!isDriveAbs && !isPosixAbs) return '';
  return p;
}

/** True for local markdown image sources that point to a raster image file (Windows drive / file:// / /C:/). */
export function isCodexLocalRasterImageSrc(rawSrc: string): boolean {
  let s = (rawSrc || '').trim();
  if (!s) return false;
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
  if (!s || /^(?:https?:|data:|blob:)/i.test(s)) return false;
  if (!/^(?:file:\/\/|[a-zA-Z]:[\\/]|\/[a-zA-Z]:[\\/])/i.test(s)) return false;
  let clean = s.replace(/[?#].*$/, '');
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw when malformed
  }
  return CODEX_RASTER_IMAGE_EXT_RE.test(clean);
}

/** True for remote https markdown image sources pointing at a raster image file (public hosts only). */
export function isCodexRemoteRasterImageSrc(rawSrc: string): boolean {
  let s = (rawSrc || '').trim();
  if (!s) return false;
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
  if (!/^https:\/\//i.test(s)) return false;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
    /^\[?f[cd][0-9a-f]{2}:|^\[?fe80:/i.test(host)
  ) {
    return false;
  }
  let pathname = url.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // keep raw pathname
  }
  return CODEX_RASTER_IMAGE_EXT_RE.test(pathname);
}

/**
 * Parse a raw Codex assistant message the way Codex Desktop does:
 * - `:codex-file-citation{... purpose="output"}` (and legacy citations without `purpose`/cell anchors)
 *   are collected as output deliverables and removed from the prose (rendered as file cards at the end);
 *   `purpose="source"` and cell-anchored citations are removed without a card.
 * - any other `:codex-*{...}` directive is stripped.
 * - standalone raster markdown images `![alt](path)` (local file or public https URL) become ordered image
 *   blocks so the mobile UI can show them through the shared image gallery/lightbox; unresolvable / non-raster
 *   images stay as markdown text (existing fallback pill).
 * Fenced code blocks are left verbatim.
 */
export function parseCodexAgentMessage(rawText: string): ParsedCodexAgentMessage {
  const blocks: CodexParsedMessageBlock[] = [];
  const deliverables: MessageDeliverable[] = [];
  const seenDeliverables = new Set<string>();
  if (!rawText) return { blocks, deliverables };

  const pushText = (text: string) => {
    const t = text.replace(/\n{3,}/g, '\n\n').trim();
    if (!t) return;
    const last = blocks[blocks.length - 1];
    if (last && last.type === 'text') last.text = `${last.text}\n\n${t}`;
    else blocks.push({ type: 'text', text: t });
  };

  const parts = rawText.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);
  for (let pi = 0; pi < parts.length; pi++) {
    const part = parts[pi] || '';
    if (!part) continue;
    if (pi % 2 === 1) {
      // Fenced code block: keep verbatim (including internal blank lines) and keep it a separate block.
      blocks.push({ type: 'text', text: part });
      continue;
    }
    let prose = part.replace(CODEX_FILE_CITATION_RE, (_m, attrs: string) => {
      const kv = parseCodexDirectiveAttrs(attrs);
      const path = normalizeCodexCitationPath(kv.path || '');
      const purpose = (kv.purpose || '').toLowerCase();
      const hasCellAnchor = Boolean((kv.sheet || '').trim() || (kv.range || '').trim());
      const isOutput = purpose === 'output' || (!purpose && !hasCellAnchor);
      if (path && isOutput) {
        const key = path.replace(/\\/g, '/').toLowerCase();
        if (!seenDeliverables.has(key)) {
          seenDeliverables.add(key);
          const name = basenameFromPath(path) || path;
          const dot = name.lastIndexOf('.');
          const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined;
          deliverables.push({
            path,
            name,
            ...(ext ? { ext } : {}),
            ...(kv.artifact_kind ? { artifactKind: kv.artifact_kind } : {}),
          });
        }
      }
      return '';
    });
    prose = prose.replace(CODEX_ANY_DIRECTIVE_RE, '');
    const lines = prose.split('\n');
    let buf: string[] = [];
    const flushBuf = () => {
      const t = buf.join('\n');
      buf = [];
      if (t.trim()) pushText(t);
    };
    for (const line of lines) {
      const bm = line.match(CODEX_BLOCK_IMAGE_RE);
      if (bm) {
        let src = bm[2].trim();
        if (src.startsWith('<') && src.endsWith('>')) src = src.slice(1, -1).trim();
        if (isCodexLocalRasterImageSrc(src) || isCodexRemoteRasterImageSrc(src)) {
          flushBuf();
          blocks.push({ type: 'image', alt: bm[1], src, raw: line.trim() });
          continue;
        }
      }
      buf.push(line);
    }
    flushBuf();
  }
  return { blocks, deliverables };
}

/**
 * Sanitized markdown for a raw Codex message: citations / control directives removed, images kept as
 * markdown so they still render through the standard markdown fallback where the structured blocks are
 * not used. (The Codex adapter uses `parseCodexAgentMessage` for structured rendering.)
 */
export function normalizeCodexMessageMarkdown(text: string): string {
  if (!text || !text.includes(':codex-')) return text;
  const parsed = parseCodexAgentMessage(text);
  return parsed.blocks
    .map((b) => (b.type === 'text' ? b.text || '' : b.raw || ''))
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

/**
 * Final assistant reply text: joins all Codex `final` segments (images split the final answer into several
 * text segments). Codex messages with role-tagged segments never fall back to `work` commentary; messages
 * with only role-less interleaved segments (Claude/Antigravity) keep the "last text segment" behavior.
 */
export function getAssistantFinalText(msg: Pick<ChatMessage, 'content' | 'segments'>): string {
  if (msg.segments && msg.segments.length > 0) {
    const hasRoleTags = msg.segments.some((s) => Boolean(s.role));
    if (hasRoleTags) {
      return msg.segments
        .filter((s) => s.role === 'final' && typeof s.text === 'string' && s.text.trim())
        .map((s) => (s.text || '').trim())
        .join('\n\n');
    }
    for (let i = msg.segments.length - 1; i >= 0; i--) {
      const t = msg.segments[i].text?.trim();
      if (t) return msg.segments[i].text || t;
    }
  }
  return msg.content;
}

export interface VisibleMessageImageEntry {
  /** Raw index into `ChatMessage.attachments`. */
  rawIdx: number;
  att: MessageAttachment;
  thumbSrc: string;
  fullSrc: string;
  /** 1-based position within the currently visible image set (thumbnail badge / lightbox counter). */
  pos: number;
  total: number;
}

/**
 * Images that should be visible/counted for a message given its Codex "Worked for" fold state.
 * When the fold is collapsed, commentary (`role: 'work'`) inline images are hidden from both the
 * thumbnail badges and the lightbox gallery so the counter always matches what the user can see.
 * For role-less messages (user attachments / Claude / Antigravity) every usable image attachment counts.
 */
export function collectVisibleMessageImages(
  msg: Pick<ChatMessage, 'attachments' | 'segments' | 'workedForFold'>,
  opts: { workExpanded: boolean }
): VisibleMessageImageEntry[] {
  const atts = msg.attachments || [];
  const allImages: Array<{
    rawIdx: number;
    att: MessageAttachment;
    thumbSrc: string;
    fullSrc: string;
  }> = [];
  atts.forEach((att, rawIdx) => {
    if (att.kind !== 'image') return;
    const fullSrc = att.fullUrl || att.dataUrl || att.thumbUrl;
    const thumbSrc = att.thumbUrl || att.dataUrl || att.fullUrl;
    if (!fullSrc || !thumbSrc) return;
    allImages.push({ rawIdx, att, thumbSrc, fullSrc });
  });
  if (allImages.length === 0) return [];
  let ordered = allImages;
  if (msg.segments && msg.segments.length > 0) {
    const isFold = Boolean(
      msg.workedForFold &&
        msg.segments.some(
          (s) =>
            s.role === 'work' &&
            (Boolean(s.text?.trim()) || Boolean(s.stepIds?.length) || Boolean(s.imageIdxs?.length))
        ) &&
        msg.segments.some(
          (s) => s.role === 'final' && (Boolean(s.text?.trim()) || Boolean(s.imageIdxs?.length))
        )
    );
    const segsToUse = isFold && !opts.workExpanded
      ? msg.segments.filter(
          (s: MessageSegment) =>
            s.role === 'final' && (Boolean(s.text?.trim()) || Boolean(s.imageIdxs?.length))
        )
      : msg.segments;
    const orderedIdxs: number[] = [];
    for (const seg of segsToUse) {
      for (const idx of seg.imageIdxs || []) {
        if (!orderedIdxs.includes(idx)) orderedIdxs.push(idx);
      }
    }
    if (orderedIdxs.length > 0) {
      const byIdx = new Map(allImages.map((x) => [x.rawIdx, x]));
      const picked = orderedIdxs
        .map((idx) => byIdx.get(idx))
        .filter((x): x is (typeof allImages)[number] => Boolean(x));
      if (picked.length > 0) ordered = picked;
    }
  }
  const total = ordered.length;
  return ordered.map((x, i) => ({ ...x, pos: i + 1, total }));
}

/** Compact Antigravity-style relative time: "now", "5m", "7h", "1d", "6d", "2w" */
/**
 * File-changes cards belong to a finished turn only: hide them while the turn is still running
 * (including mid-turn steer segments), and show them on the final message once the turn settles.
 */
export function shouldShowTurnFileChanges(
  msg: Pick<ChatMessage, 'fileChanges' | 'turnComplete' | 'pending' | 'turnFinal'>,
  opts: { isActiveRunningMsg: boolean; isTurnActive: boolean }
): boolean {
  if (!msg.fileChanges || msg.fileChanges.length === 0) return false;
  if (msg.turnFinal === false) return false;
  if (opts.isActiveRunningMsg || msg.pending) return false;
  if (msg.turnComplete === true) return true;
  if (msg.turnComplete === false) return false;
  // Legacy payloads without turnComplete: never show while the session's turn is still active.
  return !opts.isTurnActive;
}

export function formatCompactRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const diffMo = Math.floor(diffDay / 30);
  if (diffMo < 12) return `${diffMo}mo`;
  return `${Math.floor(diffMo / 12)}y`;
}

export function formatVerboseRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const compact = formatCompactRelativeTime(timestampMs, nowMs);
  return compact === 'now' ? 'just now' : `${compact} ago`;
}

export function formatResetCountdown(resetIso: string | undefined, nowMs = Date.now()): string {
  if (!resetIso) return '';
  const target = Date.parse(resetIso);
  if (!Number.isFinite(target)) return '';
  const diffMin = Math.max(0, Math.round((target - nowMs) / 60000));
  if (diffMin < 60) return `Resets in ${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) {
    return mins > 0 ? `Resets in ${hours}h ${mins}m` : `Resets in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `Resets in ${days}d ${remHours}h` : `Resets in ${days}d`;
}

/**
 * Exact local reset clock/date matching Adie's preference:
 * - Same-day / 5h limit: "Resets 16:30"
 * - Different day / weekly / monthly: "Resets 12月28日 16:30" (includes year only if different year)
 */
export function formatResetAbsoluteTime(
  resetIso: string | undefined,
  window?: string,
  nowMs = Date.now()
): string {
  if (!resetIso) return '';
  const targetMs = Date.parse(resetIso);
  if (!Number.isFinite(targetMs)) return '';
  const d = new Date(targetMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const isShortWindow = (window || '').toLowerCase() === '5h' || (window || '').toLowerCase() === 'primary';
  if (sameDay && (isShortWindow || targetMs - nowMs <= 18 * 3600 * 1000)) {
    return `Resets ${hh}:${mm}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `Resets ${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  }
  return `Resets ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

/**
 * Display order for quota buckets within a group: short rolling windows first
 * (5h → daily → weekly → monthly); unknown windows keep their original order at the end.
 * Applied uniformly to every agent group (Gemini / Claude & GPT / Codex).
 */
export function quotaWindowSortRank(window: string | undefined): number {
  const w = (window || '').toLowerCase();
  if (w === '5h') return 0;
  if (w === 'daily' || w === 'day') return 1;
  if (w === 'weekly') return 2;
  if (w === 'monthly') return 3;
  return 9;
}

export function sortQuotaBuckets<T extends { window: string }>(buckets: readonly T[]): T[] {
  return buckets
    .map((bucket, index) => ({ bucket, index, rank: quotaWindowSortRank(bucket.window) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.bucket);
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatDuration(ms: number | undefined, includeZeroSec = false): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 500) return includeZeroSec ? '0s' : '';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

/** Chinese Antigravity-style duration: "48秒", "1分钟11秒", "5分钟", "1小时5分钟" */
export function formatDurationZh(ms: number | undefined, includeZeroSec = false): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec <= 0) return includeZeroSec ? '0秒' : '';
  if (totalSec < 60) return `${totalSec}秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}分钟${secs}秒` : `${mins}分钟`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}小时${remMins}分钟` : `${hrs}小时`;
}

/** Exact local clock time for user & assistant messages: "12:05", "昨天 23:11", "12/20 14:32" */
export function formatExactTime(timestampMs: number | undefined, nowMs = Date.now()): string {
  if (!timestampMs || !Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const d = new Date(timestampMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const timeStr = `${hh}:${mm}`;

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  const targetDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

  if (targetDayStart >= todayStart) return timeStr;
  if (targetDayStart >= yesterdayStart) return `昨天 ${timeStr}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) return `${mo}/${da} ${timeStr}`;
  return `${d.getFullYear()}/${mo}/${da} ${timeStr}`;
}

/** Fallback prompt the Claude adapter appends when a message only carries images (no user caption). */
export const CLAUDE_IMAGE_ONLY_PROMPT = 'Please inspect the attached image(s).';

const UPLOADED_IMAGE_MARKER_ONLY_RE = /\[Uploaded image saved at:\s*[^\]]+\]/i;
const UPLOADED_IMAGE_MARKER_STRIP_RE = /\[Uploaded image saved at:\s*[^\]]+\]\s*/gi;
const UPLOADED_VIDEO_MARKER_ONLY_RE = /\[已从手机上传视频到电脑本机:\s*"/;
const UPLOADED_VIDEO_MARKER_RE = /\[已从手机上传视频到电脑本机:\s*"([^"]+)"(?:\s*\(([^)]*)\))?[^\]]*\]/g;
const UPLOADED_VIDEO_MARKER_STRIP_RE = /\[已从手机上传视频到电脑本机:\s*"[^"]+"(?:\s*\([^)]*\))?[^\]]*\]\s*/g;
const UPLOADED_FILE_MARKER_ONLY_RE = /\[已从手机上传文件到电脑本机:\s*"/;
const UPLOADED_FILE_MARKER_RE = /\[已从手机上传文件到电脑本机:\s*"([^"]+)"(?:\s*\(([^)]*)\))?[^\]]*\]/g;
const UPLOADED_FILE_MARKER_STRIP_RE = /\[已从手机上传文件到电脑本机:\s*"[^"]+"(?:\s*\([^)]*\))?[^\]]*\]\s*/g;
const ATTACHED_LOCAL_FILE_ONLY_RE = /\[Attached local file:\s*[^\r\n\]]+\]\r?\n`{3,4}\r?\n/;
const ATTACHED_LOCAL_FILE_BLOCK_RE =
  /\[Attached local file:\s*([^\r\n\]]+?)(?:\s*\(([\d.]+\s*(?:B|KB|MB|GB))\))?\]\r?\n(`{3,4})(?:\r?\n[\s\S]*?)?\r?\n\3(?=\r?\n|$)\s*/g;

export interface UploadedVideoRef {
  path: string;
  name: string;
  mimeType?: string;
  durationSec?: number;
}

export interface UploadedFileRef {
  path?: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
}

function parseFormattedBytes(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^([\d.]+)\s*(B|KB|MB|GB)$/i);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = m[2].toUpperCase();
  if (unit === 'B') return Math.round(val);
  if (unit === 'KB') return Math.round(val * 1024);
  if (unit === 'MB') return Math.round(val * 1024 * 1024);
  if (unit === 'GB') return Math.round(val * 1024 * 1024 * 1024);
  return undefined;
}

/** Remove bridge-injected `[Uploaded image saved at: ...]` path markers from user text. */
export function stripUploadedImageMarkers(text: string): string {
  if (!text) return '';
  return text.replace(UPLOADED_IMAGE_MARKER_STRIP_RE, '').trim();
}

/** Extract mobile-uploaded desktop video path markers like `[已从手机上传视频到电脑本机: "D:\...\clip.mp4" (12 MB, video/mp4, 0:12) ...]`. */
export function extractUploadedVideosFromText(text: string): UploadedVideoRef[] {
  const out: UploadedVideoRef[] = [];
  if (!text) return out;
  const seen = new Set<string>();
  const re = new RegExp(UPLOADED_VIDEO_MARKER_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const videoPath = m[1].trim();
    if (!videoPath) continue;
    const key = videoPath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = (m[2] || '').trim();
    let mimeType: string | undefined;
    let durationSec: number | undefined;
    for (const part of meta.split(',').map((x) => x.trim()).filter(Boolean)) {
      if (!mimeType && /^video\/[a-z0-9.+-]+$/i.test(part)) mimeType = part.toLowerCase();
      const dm = part.match(/^(\d+):(\d{2})$/);
      if (dm && durationSec === undefined) durationSec = Number(dm[1]) * 60 + Number(dm[2]);
    }
    const base = basenameFromPath(videoPath) || '视频';
    const name = base.replace(/^\d{6}-[0-9a-f]{4}-/i, '') || base;
    out.push({ path: videoPath, name, mimeType, durationSec });
  }
  return out;
}

export function stripUploadedVideoMarkers(text: string): string {
  if (!text) return '';
  return text.replace(UPLOADED_VIDEO_MARKER_STRIP_RE, '').trim();
}

/**
 * Extract mobile-uploaded file markers (`[已从手机上传文件到电脑本机: "D:\...\doc.pdf" (227 KB, application/pdf) ...]`)
 * and inline small text file attachments (`[Attached local file: note.txt (12 B)]\n```...```) in original order.
 */
export function extractUploadedFilesFromText(text: string): UploadedFileRef[] {
  if (!text) return [];
  const entries: Array<{ idx: number; ref: UploadedFileRef }> = [];
  const seenPaths = new Set<string>();

  const desktopRe = new RegExp(UPLOADED_FILE_MARKER_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = desktopRe.exec(text)) !== null) {
    const filePath = m[1].trim();
    if (!filePath) continue;
    const key = filePath.toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    const meta = (m[2] || '').trim();
    let mimeType: string | undefined;
    let sizeBytes: number | undefined;
    for (const part of meta.split(',').map((x) => x.trim()).filter(Boolean)) {
      if (!mimeType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(part)) {
        mimeType = part.toLowerCase();
      } else if (sizeBytes === undefined) {
        const parsed = parseFormattedBytes(part);
        if (parsed !== undefined) sizeBytes = parsed;
      }
    }
    const base = basenameFromPath(filePath) || '文件';
    const name = base.replace(/^\d{6}-[0-9a-f]{4}-/i, '') || base;
    entries.push({ idx: m.index, ref: { path: filePath, name, mimeType, sizeBytes } });
  }

  const inlineRe = new RegExp(ATTACHED_LOCAL_FILE_BLOCK_RE.source, 'g');
  while ((m = inlineRe.exec(text)) !== null) {
    const rawName = (m[1] || '').trim();
    if (!rawName) continue;
    const sizeBytes = parseFormattedBytes(m[2]);
    entries.push({
      idx: m.index,
      ref: { name: rawName, mimeType: 'text/plain', sizeBytes },
    });
  }

  entries.sort((a, b) => a.idx - b.idx);
  return entries.map((e) => e.ref);
}

export function stripUploadedFileMarkers(text: string): string {
  if (!text) return '';
  return text
    .replace(UPLOADED_FILE_MARKER_STRIP_RE, '')
    .replace(ATTACHED_LOCAL_FILE_BLOCK_RE, '')
    .trim();
}

/**
 * Resolve attachments and display text for a user message, falling back to parsing embedded
 * uploaded-file markers when the payload came from an older bridge or cached snapshot.
 */
export function resolveUserMessageAttachments(
  msg: Pick<ChatMessage, 'role' | 'content' | 'attachments'>
): { attachments: NonNullable<ChatMessage['attachments']>; displayContent: string } {
  const base = msg.attachments || [];
  if (msg.role !== 'user') return { attachments: base, displayContent: msg.content };
  let merged = base;
  if (!base.some((a) => a.kind === 'file')) {
    const parsedFiles = extractUploadedFilesFromText(msg.content);
    if (parsedFiles.length > 0) {
      merged = [
        ...base,
        ...parsedFiles.map((ref) => ({
          kind: 'file' as const,
          mimeType: ref.mimeType || 'application/octet-stream',
          name: ref.name,
          ...(ref.sizeBytes ? { sizeBytes: ref.sizeBytes } : {}),
          ...(ref.path ? { sourcePath: ref.path } : {}),
        })),
      ];
    }
  }
  const displayContent = merged.length > 0 ? normalizeUploadedMediaDisplayText(msg.content) : msg.content;
  return { attachments: merged, displayContent };
}

/**
 * Display text for a user bubble whose raw prompt may contain bridge-injected image path markers,
 * mobile-uploaded video path markers, or mobile-uploaded file markers. Drops the synthetic
 * image-only fallback prompt.
 */
export function normalizeUploadedMediaDisplayText(text: string): string {
  if (!text) return '';
  const hasMarker =
    UPLOADED_IMAGE_MARKER_ONLY_RE.test(text) ||
    UPLOADED_VIDEO_MARKER_ONLY_RE.test(text) ||
    UPLOADED_FILE_MARKER_ONLY_RE.test(text) ||
    ATTACHED_LOCAL_FILE_ONLY_RE.test(text);
  if (!hasMarker) return text.trim();
  const stripped = stripUploadedFileMarkers(stripUploadedVideoMarkers(stripUploadedImageMarkers(text)));
  return stripped === CLAUDE_IMAGE_ONLY_PROMPT ? '' : stripped;
}

/** Backwards-compatible alias. */
export const normalizeUploadedImageDisplayText = normalizeUploadedMediaDisplayText;

export function formatBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function estimateBase64Bytes(b64: string): number {
  if (!b64) return 0;
  const trimmed = b64.trim();
  const pad = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - pad);
}

export function computeLineDiffStats(
  oldText: string,
  newText: string,
  maxDiffChars = 1400
): { added: number; removed: number; diff: string } {
  const oldLines = oldText ? oldText.replace(/\r\n/g, '\n').split('\n') : [];
  const newLines = newText ? newText.replace(/\r\n/g, '\n').split('\n') : [];
  // Trim common prefix and suffix to estimate minimal changed hunks fast without O(N^2) blowup
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }
  const removedSlice = oldLines.slice(start, endOld + 1);
  const addedSlice = newLines.slice(start, endNew + 1);
  const previewLines: string[] = [];
  for (const l of removedSlice.slice(0, 18)) previewLines.push(`- ${l}`);
  if (removedSlice.length > 18) previewLines.push(`... (${removedSlice.length - 18} more removed lines)`);
  for (const l of addedSlice.slice(0, 24)) previewLines.push(`+ ${l}`);
  if (addedSlice.length > 24) previewLines.push(`... (${addedSlice.length - 24} more added lines)`);
  return {
    added: addedSlice.length,
    removed: removedSlice.length,
    diff: previewLines.join('\n').slice(0, maxDiffChars),
  };
}

export function computeUnifiedDiffStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

/**
 * Compact a raw unified diff (e.g. Codex full-file or context-heavy patch) down to changed hunks ±2 context lines
 * with real line numbers (`+12|code`, `-12|code`, ` 11|code`) and `@@ +N more lines @@` separators so slicing for
 * transport NEVER drops actual `+`/`-` hunks!
 */
export function compactUnifiedDiff(raw: string, maxChars = 2800): string {
  if (!raw) return '';
  const rawLines = raw.split(/\r?\n/);

  // Already formatted in Antigravity `+N|code` numbered format: only trim cleanly on newline boundary
  if (rawLines.some((l) => /^[+\- ]\d+\|/.test(l))) {
    if (raw.length <= maxChars) return raw;
    const out: string[] = [];
    let len = 0;
    for (const l of rawLines) {
      if (len + l.length + 1 > maxChars) break;
      out.push(l);
      len += l.length + 1;
    }
    return out.join('\n');
  }

  // Filter git/patch file headers while preserving content lines
  const filtered: string[] = [];
  for (const line of rawLines) {
    if (
      /^diff --git\s/.test(line) ||
      /^index\s+[0-9a-f]+\.\.[0-9a-f]+/i.test(line) ||
      /^(?:new|deleted)\s+file\s+mode\s/.test(line) ||
      /^(?:\+\+\+|---)\s/.test(line) ||
      /^\*\*\*\s+(?:Begin Patch|End Patch|(?:Add|Update|Delete)\s+File:|Move to:)/.test(line)
    ) {
      continue;
    }
    filtered.push(line);
  }

  const hasHunkHeaders = filtered.some((l) => /^@@\s*-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@/.test(l));
  const hasCtxLines = filtered.some((l) => l.startsWith(' ') || (!l.startsWith('+') && !l.startsWith('-') && !l.startsWith('@@') && l.length > 0));

  // If this is already a compact computeLineDiffStats snippet (only +/- lines, no @@ and no context), trim cleanly by lines
  if (!hasHunkHeaders && !hasCtxLines) {
    if (filtered.join('\n').length <= maxChars) return filtered.join('\n');
    const out: string[] = [];
    let len = 0;
    for (const l of filtered) {
      if (len + l.length + 1 > maxChars) break;
      out.push(l);
      len += l.length + 1;
    }
    return out.join('\n');
  }

  interface Entry {
    kind: 'add' | 'del' | 'ctx' | 'sep';
    lineNum: number;
    text: string;
  }

  const entries: Entry[] = [];
  let oldLn = 1;
  let newLn = 1;
  let startedHunk = false;

  for (const line of filtered) {
    const hunk = line.match(/^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@(.*)$/);
    if (hunk) {
      const nextOld = Number(hunk[1]);
      const nextNew = Number(hunk[2]);
      if (startedHunk && nextNew > newLn) {
        entries.push({ kind: 'sep', lineNum: nextNew, text: `+${nextNew - newLn} more lines` });
      } else if (!startedHunk && nextNew > 1) {
        entries.push({ kind: 'sep', lineNum: nextNew, text: `+${nextNew - 1} more lines` });
      }
      oldLn = nextOld;
      newLn = nextNew;
      startedHunk = true;
      continue;
    }
    if (line === '\\ No newline at end of file') continue;
    // Bare YAML frontmatter `---` emitted without a leading space by Codex patches is context, NOT a deleted `--` line!
    if (line === '---') {
      entries.push({ kind: 'ctx', lineNum: newLn, text: '---' });
      oldLn++;
      newLn++;
      startedHunk = true;
    } else if (line.startsWith('+')) {
      entries.push({ kind: 'add', lineNum: newLn++, text: line.slice(1) });
      startedHunk = true;
    } else if (line.startsWith('-')) {
      entries.push({ kind: 'del', lineNum: oldLn++, text: line.slice(1) });
      startedHunk = true;
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      entries.push({ kind: 'ctx', lineNum: newLn, text });
      oldLn++;
      newLn++;
      startedHunk = true;
    }
  }

  // Keep only changed lines ± 2 context lines so giant unchanged prefixes NEVER push real changes past maxChars!
  const changedIdx: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].kind === 'add' || entries[i].kind === 'del') changedIdx.push(i);
  }
  if (changedIdx.length === 0) {
    return filtered.join('\n').slice(0, maxChars);
  }

  const keep = new Set<number>();
  for (const idx of changedIdx) {
    for (let k = Math.max(0, idx - 2); k <= Math.min(entries.length - 1, idx + 2); k++) {
      if (entries[k].kind !== 'sep') keep.add(k);
    }
  }

  const out: string[] = [];
  let len = 0;
  let skippedCtx = 0;

  const pushLine = (s: string): boolean => {
    if (len + s.length + 1 > maxChars) return false;
    out.push(s);
    len += s.length + 1;
    return true;
  };

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind === 'sep') {
      if (skippedCtx > 0) {
        if (!pushLine(`@@ +${skippedCtx} more lines @@`)) break;
        skippedCtx = 0;
      }
      if (!pushLine(`@@ ${e.text} @@`)) break;
      continue;
    }
    if (!keep.has(i)) {
      skippedCtx++;
      continue;
    }
    if (skippedCtx > 0) {
      if (!pushLine(`@@ +${skippedCtx} more lines @@`)) break;
      skippedCtx = 0;
    }
    const sym = e.kind === 'add' ? '+' : e.kind === 'del' ? '-' : ' ';
    if (!pushLine(`${sym}${e.lineNum}|${e.text}`)) break;
  }

  if (skippedCtx > 0 && len + 24 <= maxChars) {
    out.push(`@@ +${skippedCtx} more lines @@`);
  }

  return out.join('\n');
}

export interface DateGroup {
  key: string;
  label: string;
  sessions: SessionSummary[];
}

function localDayStart(ms: number): Date {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/**
 * Group sessions by last active date:
 * - 今天 (Today)
 * - 昨天 (Yesterday)
 * - YYYY-MM-DD (for older dates)
 */
export function groupSessionsByDate(sessions: SessionSummary[], nowMs = Date.now()): DateGroup[] {
  const todayStart = localDayStart(nowMs).getTime();
  const yesterdayStart = todayStart - 86_400_000;

  const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  const map = new Map<string, DateGroup>();

  for (const s of sorted) {
    const dayStart = localDayStart(s.updatedAt || nowMs);
    const dayMs = dayStart.getTime();
    let key: string;
    let label: string;
    if (dayMs >= todayStart) {
      key = 'today';
      label = '今天';
    } else if (dayMs >= yesterdayStart) {
      key = 'yesterday';
      label = '昨天';
    } else {
      const y = dayStart.getFullYear();
      const m = String(dayStart.getMonth() + 1).padStart(2, '0');
      const d = String(dayStart.getDate()).padStart(2, '0');
      key = `${y}-${m}-${d}`;
      label = key;
    }
    let group = map.get(key);
    if (!group) {
      group = { key, label, sessions: [] };
      map.set(key, group);
    }
    group.sessions.push(s);
  }

  return Array.from(map.values());
}

export type SessionStatusGroupKey = 'blocked' | 'running' | 'unread' | 'idle';

export interface SessionStatusGroup {
  key: SessionStatusGroupKey;
  label: string;
  sessions: SessionSummary[];
}

const SESSION_STATUS_GROUPS: Array<{ key: SessionStatusGroupKey; label: string }> = [
  { key: 'blocked', label: 'Needs Input' },
  { key: 'running', label: 'Running' },
  { key: 'unread', label: 'Unread' },
  { key: 'idle', label: 'Idle' },
];

/**
 * Home/list "running" derives from the main turn status only. Outliving background work
 * (`hasRunningSubagents` with status idle) does not make the main conversation running
 * (matches Claude Desktop: the reply is finished while background tasks keep running);
 * Antigravity / Codex still promote `status` to running themselves when their work is active.
 */
export function isSessionRunning(session: Pick<SessionSummary, 'status'>): boolean {
  return session.status === 'running' || session.status === 'cancelling';
}

/**
 * Status grouping mirroring Antigravity desktop sidebar (Needs Input -> Running -> Unread -> Idle):
 * fixed group order, empty groups omitted, and sessions inside each group stay strictly newest-first
 * (unread is never floated above read sessions inside Idle). Pinned sessions are excluded upstream.
 */
export function groupSessionsByStatus(
  sessions: SessionSummary[],
  unreadIds?: ReadonlySet<string>
): SessionStatusGroup[] {
  const sorted = [...sessions].sort(
    (a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  const buckets: Record<SessionStatusGroupKey, SessionSummary[]> = {
    blocked: [],
    running: [],
    unread: [],
    idle: [],
  };
  for (const s of sorted) {
    if (s.status === 'waiting') buckets.blocked.push(s);
    else if (isSessionRunning(s)) buckets.running.push(s);
    else if (unreadIds?.has(s.id)) buckets.unread.push(s);
    else buckets.idle.push(s);
  }
  return SESSION_STATUS_GROUPS.filter((g) => buckets[g.key].length > 0).map((g) => ({
    ...g,
    sessions: buckets[g.key],
  }));
}

export function basenameFromPath(p: string | undefined): string {
  if (!p) return '';
  const cleaned = p.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

/**
 * Stable signature of the session-list fields used by Home / snapshots. Used to decide whether a snapshot
 * or summary update is materially different (avoids broadcasting/broadcasting-on-poll churn for detail-only fields).
 */
export function sessionSummaryListSignature(s: SessionSummary): string {
  return JSON.stringify([
    s.id,
    s.agent,
    s.nativeId,
    s.title,
    s.preview,
    s.projectId || '',
    s.projectName || '',
    s.projectPath || '',
    s.modelId || '',
    s.modelLabel || '',
    s.effort || '',
    s.permissionModeId || '',
    s.permissionModeLabel || '',
    s.status,
    s.hasRunningSubagents ? 1 : 0,
    s.interrupted ? 1 : 0,
    s.interruptReason || '',
    s.autoResumePending ? 1 : 0,
    s.pinned ? 1 : 0,
    s.archived ? 1 : 0,
    s.createdAt,
    s.updatedAt,
    s.messageCount ?? '',
    s.isLiveDesktop ? 1 : 0,
    s.limitAlert ? JSON.stringify(s.limitAlert) : '',
    s.needsInput ? JSON.stringify(s.needsInput) : '',
    // Full pending question (ask/recap/actions/readonlyReason) so field changes are never dropped by snapshot patches.
    s.pendingQuestion ? JSON.stringify(s.pendingQuestion) : '',
    s.lastViewedAt ?? '',
    s.unread === undefined ? '' : s.unread ? 1 : 0,
  ]);
}

export function parsePrefixedSessionId(prefixed: string): { agent: 'antigravity' | 'claude' | 'codex'; nativeId: string } | null {
  const idx = prefixed.indexOf(':');
  if (idx <= 0) return null;
  const agent = prefixed.slice(0, idx);
  const nativeId = prefixed.slice(idx + 1);
  if (
    (agent === 'antigravity' || agent === 'claude' || agent === 'codex') &&
    nativeId.length > 0 &&
    nativeId.length <= 180 &&
    nativeId !== '.' &&
    nativeId !== '..' &&
    !nativeId.includes('..') &&
    !/[\s/\\]/.test(nativeId)
  ) {
    return { agent, nativeId };
  }
  return null;
}

/**
 * True for the virtual "无项目" option of any agent (Claude's internal id stays `__no_folder__`,
 * displayed as `无项目` like the other two agents).
 * All three adapters expose it as a ProjectOption without a folder path (Antigravity `outside-of-project`,
 * Claude `__no_folder__`, Codex `__no_project__`).
 */
export function isNoProjectOption(p: { id?: string; path?: string } | null | undefined): boolean {
  if (!p) return false;
  if (p.id === '__no_folder__' || p.id === '__no_project__' || p.id === 'outside-of-project') return true;
  return !p.path;
}

/**
 * Default project for a New conversation: the agent's recently used real project first, never the
 * virtual "无项目" option (which stays pinned to the top of the picker but is not auto-selected).
 */
export function pickDefaultProjectOption<T extends { id?: string; path?: string }>(
  projects: T[] | undefined | null,
  recentProjectId?: string
): T | undefined {
  const list = Array.isArray(projects) ? projects : [];
  if (list.length === 0) return undefined;
  const real = list.filter((p) => !isNoProjectOption(p));
  const recent = recentProjectId ? real.find((p) => p.id === recentProjectId) : undefined;
  return recent || real[0] || list.find((p) => isNoProjectOption(p)) || list[0];
}
