export type AgentId = 'antigravity' | 'claude' | 'codex';

export type RunStatus = 'idle' | 'running' | 'waiting' | 'cancelling' | 'error';

export interface EffortOption {
  id: string;
  label: string;
}

export interface ModelOption {
  id: string;
  label: string;
  shortLabel?: string;
  tier?: string; // e.g. "High", "Medium", "XHigh", "Max"
  /** Sub-model label for two-level tiered model groups (e.g. "Gemini Neon" under "Orchestrator"). */
  subGroup?: string;
  /** Optional provider identifier for the sub-group row (e.g. "google", "anthropic"). */
  subGroupProvider?: string;
  tag?: string; // e.g. "New"
  description?: string;
  provider?: string; // e.g. "google", "anthropic", "openai", "deepseek"
  /** Bundled provider logo slug (e.g. "deepseek", "kimi", "gemini", "claude"); UI falls back to the agent logo when absent. */
  providerIcon?: string;
  mappedBackend?: string; // e.g. real backend model behind a routed alias (CC Switch route / ANTHROPIC_MODEL)
  supportsImages?: boolean;
  maxContextTokens?: number;
  efforts?: EffortOption[];
  defaultEffort?: string;
  isDefault?: boolean;
  remainingFraction?: number;
  resetTime?: string;
}

export interface ProjectOption {
  id: string;
  agent: AgentId;
  name: string;
  path: string;
  uri?: string;
  branch?: string;
  lastUsedAt?: number;
}

export interface FolderEntry {
  name: string;
  path: string;
  hidden?: boolean;
}

export interface FolderListing {
  /** Current folder path, or '' when listing drive roots */
  path: string;
  /** Parent folder path; '' returns to drive roots, null means no parent */
  parent: string | null;
  folders: FolderEntry[];
  roots?: boolean;
  truncated?: boolean;
}

export interface CreateProjectPayload {
  agent: AgentId;
  /** Existing folder to register as a project */
  folderPath?: string;
  /** New empty-project folder name (created under the agent's default project root) */
  name?: string;
}

export interface QuotaBucket {
  id: string;
  group: string;
  label: string;
  window: string; // "5h" | "weekly" | "monthly" | string
  remainingFraction: number; // 0..1
  resetTime?: string;
  description?: string;
}

export interface PermissionModeOption {
  id: string;
  label: string;
  shortLabel?: string;
  description?: string;
  risk?: 'low' | 'medium' | 'high';
}

export interface AgentCapabilities {
  agent: AgentId;
  displayName: string;
  available: boolean;
  statusDetail: string;
  canCreateSession: boolean;
  canSendMessage: boolean;
  canSwitchModel: boolean;
  canSwitchPermissionMode?: boolean;
  canCancelTurn: boolean;
  canAttachImages: boolean;
  canPinSession: boolean;
  models: ModelOption[];
  defaultModelId?: string;
  recentModelId?: string;
  permissionModes?: PermissionModeOption[];
  defaultPermissionModeId?: string;
  currentPermissionModeId?: string;
  projects: ProjectOption[];
  recentProjectId?: string;
  /** Default parent directory offered by the agent's desktop app for new projects */
  defaultProjectRoot?: string;
  quotas: QuotaBucket[];
}

export interface LimitAlert {
  kind: 'quota' | 'credits' | 'rate_limit' | 'error';
  message: string;
  resetTime?: string;
  code?: string;
}

export interface NeedsInputInfo {
  kind: 'approval' | 'question';
  title: string;
  detail?: string;
  ts: number;
}

export interface QuestionOption {
  /** Adapter-native option id (echoed back on submit) */
  id: string;
  label: string;
  description?: string;
}

export interface QuestionItem {
  /** Adapter-native question id (echoed back on submit) */
  id: string;
  header?: string;
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
  /** Allow typing a custom answer ("Other") */
  allowOther?: boolean;
  allowSkip?: boolean;
  secret?: boolean;
}

export interface NextStepAction {
  id: string;
  label: string;
  /** Text sent as the next user message when clicked (falls back to label) */
  message?: string;
  description?: string;
  action?: string;
}

export interface PendingApprovalOption {
  /** Action id echoed back via AnswerQuestionPayload.actionId (`allow` / `allow_always` / `deny`) */
  id: string;
  label: string;
  description?: string;
}

/** Interactive tool-permission approval (Claude `can_use_tool`, Codex `requestApproval`, ...) */
export interface PendingApproval {
  /** Tool being approved, e.g. `Bash` / `command` / `fileChange` */
  toolName: string;
  /** Short preview of what the tool will do (command / path / args) */
  preview?: string;
  /** Why the agent is asking for approval (CLI decision reason / Codex reason) */
  reason?: string;
  options: PendingApprovalOption[];
}

/**
 * Unified in-session question card state across three agents:
 * - `tool`: agent asked a question mid-turn (Antigravity ask_question / Codex requestUserInput / Claude AskUserQuestion)
 * - `next_step`: Claude `mcp__ccd_turn__wrap_up` end-of-turn next-step box
 * - `approval`: agent asks the user to approve/deny a tool call mid-turn (Claude `can_use_tool`, Codex `requestApproval`)
 */
export interface PendingQuestion {
  /** Adapter-native identity of this pending prompt */
  id: string;
  source: 'tool' | 'next_step' | 'approval';
  title: string;
  ts: number;
  /** True when the phone can submit an answer through the adapter */
  answerable: boolean;
  /** Human-readable reason shown when answerable === false */
  readonlyReason?: string;
  /** source === 'tool' */
  questions?: QuestionItem[];
  /** source === 'next_step' */
  ask?: string;
  recap?: string;
  blocked?: boolean;
  actions?: NextStepAction[];
  /** source === 'approval' */
  approval?: PendingApproval;
}

export interface QuestionAnswerItem {
  questionId: string;
  optionIds?: string[];
  text?: string;
  skipped?: boolean;
}

export interface AnswerQuestionPayload {
  sessionId: string;
  /** Pending question id this answer targets (guards against stale cards) */
  questionId?: string;
  /** source === 'tool': per-question answers */
  answers?: QuestionAnswerItem[];
  /** source === 'next_step': clicked action id */
  actionId?: string;
  /** source === 'next_step': free text reply */
  text?: string;
}

export interface SessionArtifactFile {
  path: string;
  name: string;
  category: 'artifact' | 'output' | 'created';
  sizeBytes?: number;
  modifiedAt?: number;
  ext?: string;
}

export interface BridgeAlertEvent {
  id: string;
  kind: 'completed' | 'needs_input';
  agent: AgentId;
  sessionId: string;
  title: string;
  body: string;
  /** Session title alone (no prompt detail), used by the in-app capsule. */
  sessionTitle?: string;
  projectName?: string;
  ts: number;
}

export interface SessionSummary {
  /** Globally unique prefixed ID: `${agent}:${nativeId}` */
  id: string;
  agent: AgentId;
  nativeId: string;
  title: string;
  preview: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  modelId?: string;
  modelLabel?: string;
  effort?: string;
  permissionModeId?: string;
  permissionModeLabel?: string;
  status: RunStatus;
  /** True when background subagents / background tasks are still running even after the main turn's result. */
  hasRunningSubagents?: boolean;
  /** True when the last turn ended abnormally mid-flight (e.g. bridge restart killed the process) without a final reply */
  interrupted?: boolean;
  /** Human-readable reason for `interrupted` (shown in the phone UI notice) */
  interruptReason?: string;
  /** A bridge auto-resume is already pending/scheduled; suppress interruption notices until it runs. */
  autoResumePending?: boolean;
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  messageCount?: number;
  isLiveDesktop?: boolean;
  limitAlert?: LimitAlert;
  needsInput?: NeedsInputInfo;
  /** Unified in-session question / next-step box (present when waiting on the user) */
  pendingQuestion?: PendingQuestion;
  lastViewedAt?: number;
  /** Authoritative desktop-native unread state (Codex read receipt / Claude lastFocusedAt / Antigravity lastUserViewTime) */
  unread?: boolean;
}

export type StepKind = 'thinking' | 'tool' | 'command' | 'file_read' | 'file_edit' | 'search' | 'image_view' | 'status';

export interface ExecutionStep {
  id: string;
  kind: StepKind;
  title: string;
  detail?: string;
  output?: string;
  /** True when `detail`/`output` were shortened or dropped by the WS transport budget; full text is available via `get_step_detail`. */
  detailPartial?: boolean;
  status: 'running' | 'done' | 'error';
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  toolName?: string;
  filePath?: string;
  added?: number;
  removed?: number;
  /** Number of source items aggregated into one step (e.g. Codex viewed-image runs); falls back to attachments.length. */
  itemCount?: number;
  /** Images/screenshots produced by this tool call (e.g. Claude Read image, SendUserFile attachments). */
  attachments?: MessageAttachment[];
}

/** On-demand full text of a single step (used when the list payload only carried a trimmed preview). */
export interface StepDetailResult {
  detail?: string;
  output?: string;
  title?: string;
  /** True when even the on-demand text hit the hard per-step cap. */
  detailPartial?: boolean;
}

export interface MessageAttachment {
  kind: 'image' | 'video' | 'file';
  mimeType: string;
  mediaId?: string;
  thumbUrl?: string;
  fullUrl?: string;
  /** Inline preview: image data URL, or video poster frame data URL. */
  dataUrl?: string;
  name?: string;
  sizeBytes?: number;
  /** Local desktop file backing this attachment when it came from a real file (e.g. Codex inline markdown images or mobile uploaded files). */
  sourcePath?: string;
  /** Video duration in seconds (video attachments only). */
  durationSec?: number;
}

/**
 * File delivered by an assistant turn (Codex Desktop output file citation), rendered as a file card
 * under the final answer instead of inline in the prose.
 */
export interface MessageDeliverable {
  path: string;
  name: string;
  /** Lowercase extension without dot (pptx / xlsx / pdf / docx ...). */
  ext?: string;
  /** Agent-native artifact kind when exposed (e.g. Codex `presentation` / `workbook`). */
  artifactKind?: string;
  sizeBytes?: number;
}

export interface FileChangeSummary {
  path: string;
  name: string;
  kind: 'create' | 'edit' | 'delete';
  added?: number;
  removed?: number;
  diff?: string;
}

/**
 * Ordered piece of a Claude Code assistant turn: a commentary/final text block followed by the
 * tool/thinking steps that ran after it (and before the next text block). Lets the mobile UI mirror
 * Claude Code Desktop's interleaved "text → tool activity strip → text" layout while keeping the
 * final reply visibly separate (no trailing stepIds).
 */
export interface MessageSegment {
  text?: string;
  stepIds?: string[];
  /**
   * Desktop-style fold role (Codex):
   * - `work`: intermediate narration or tool/image activity, folded when the Worked-for toggle is collapsed
   * - `final`: final answer block, always visible outside the fold
   * Omitted for Claude/Antigravity interleaved segments (rendered inline as before).
   */
  role?: 'work' | 'final';
  /** Codex work group layout inside the timeline: expandable tool rows or an image gallery. */
  activity?: 'tools' | 'images';
  /**
   * Inline images rendered at this point of the message flow (indices into `ChatMessage.attachments`).
   * Codex final answers embed local markdown images; the mobile UI shows them with the shared
   * thumbnail + lightbox scheme instead of an attachment pill.
   */
  imageIdxs?: number[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  turnStartedAt?: number;
  durationMs?: number;
  /**
   * Assistant segments only: false when this message was cut by a mid-turn user steer and belongs to
   * the same still-running turn (no Worked-for duration and no end timestamp). Defaults to true.
   */
  turnFinal?: boolean;
  /** User messages only: true when injected mid-turn as a steering reply (does not open a new turn). */
  steer?: boolean;
  modelId?: string;
  modelLabel?: string;
  steps?: ExecutionStep[];
  /** Interleaved text/tool segments (Claude Code / Codex). When absent the UI renders content + folded steps. */
  segments?: MessageSegment[];
  /** Fold work segments behind an inline toggled "Worked for" section instead of a drawer button (Codex desktop style). */
  workedForFold?: boolean;
  fileChanges?: FileChangeSummary[];
  /** Output files delivered by this assistant message (Codex output citations), shown as cards under the reply. */
  deliverables?: MessageDeliverable[];
  subagentIds?: string[];
  attachments?: MessageAttachment[];
  pending?: boolean;
  /** True only when this assistant message is the final message of a cleanly completed turn (file-change cards show only then) */
  turnComplete?: boolean;
  error?: string;
  limitAlert?: LimitAlert;
  /** True when this assistant turn was cut off without a final reply (bridge restart / child exit / abnormal result). */
  interrupted?: boolean;
  /** Human-readable reason for `interrupted` (shown in the phone UI notice) */
  interruptReason?: string;
  /** Assistant segment produced by a bridge auto-resume after the previous turn was interrupted. */
  autoResumed?: boolean;
  /** Present when this user message cannot be edited in place (e.g. first message has no desktop rewind point). */
  editDisabledReason?: string;
}

export interface ContextWindowInfo {
  usedTokens: number;
  maxTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  cachedTokens?: number;
  modelMaxTokens?: number;
  autoCompactThreshold?: number;
  autoCompactLabel?: string;
}

export interface TaskPlanItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';
}

export interface SubagentItem {
  id: string;
  sessionId?: string;
  role: string;
  typeName?: string;
  status: 'running' | 'completed' | 'failed';
  /** Latest result / activity snippet (surfaced in drawer rows and detail fallback). */
  preview?: string;
  /** Initial prompt snippet for identifying the subagent before output arrives. */
  promptPreview?: string;
  /** Native subagent identifier used for cross-referencing (Claude agentId / Codex thread id / Antigravity conversationId). */
  agentId?: string;
  /** Whether a separate Stop action can cancel only this subagent (false when unsupported by the desktop host). */
  canStop?: boolean;
  startedAt?: number;
  updatedAt?: number;
}

export interface BackgroundTaskItem {
  id: string;
  title: string;
  command?: string;
  status: 'running' | 'completed' | 'failed';
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  /** Latest output/progress/result snippet for the task row and expanded detail. */
  preview?: string;
  /** Log/output file path when the agent exposes one (Claude backgroundOutputPath / Antigravity logUri). */
  outputPath?: string;
  /** Agent-native task id when it differs from `id` (e.g. Claude `backgroundTaskId` / `<task-id>`). */
  taskId?: string;
  /** Agent tool/source label (e.g. Bash, run_command, terminal). */
  typeName?: string;
  /** Whether the phone can stop this task independently; omitted when unsupported. */
  canStop?: boolean;
}

export interface SessionDetail {
  summary: SessionSummary;
  /** Full chronological message history (or paginated slice when totalMessages > messages.length) */
  messages: ChatMessage[];
  totalMessages: number;
  hasMoreBefore: boolean;
  oldestIndex: number;
  contextWindow?: ContextWindowInfo;
  activeSteps?: ExecutionStep[];
  /** Real structured task checklist scoped to the latest turn (cleared immediately on new user message!) */
  taskPlan?: TaskPlanItem[];
  /** Real live execution status string (e.g. "Thinking...", "Edit file...", or current running command) */
  liveStatus?: string;
  /** Exact epoch ms when the currently-running turn started (powers live 1s ticking "Worked for X分Y秒") */
  activeTurnStartedAt?: number;
  /** Real subagents launched in this conversation */
  subagents?: SubagentItem[];
  /** Real background commands/tasks currently executing in this turn */
  backgroundTasks?: BackgroundTaskItem[];
  /** Latest turn quota/rate-limit/credits interruption alert (e.g. Antigravity 429 / Codex usageLimitExceeded) */
  limitAlert?: LimitAlert;
  /** Active approval or user-input prompt when status === 'waiting' */
  needsInput?: NeedsInputInfo;
  /** Unified in-session question / next-step box (pendingQuestion) */
  pendingQuestion?: PendingQuestion;
  /** Conversation artifacts & generated/output files (separate from code diff Review Changes) */
  outputFiles?: SessionArtifactFile[];
  capabilities: {
    canSendMessage: boolean;
    canSwitchModel: boolean;
    canCancelTurn: boolean;
    canAttachImages: boolean;
    /** Desktop allows editing an earlier message while a turn is running (the running turn is stopped/reverted). */
    canEditWhileRunning?: boolean;
    note?: string;
  };
}

export interface HostSnapshot {
  hostName: string;
  bridgeVersion: string;
  online: boolean;
  updatedAt: number;
  agents: Record<AgentId, AgentCapabilities>;
  sessions: SessionSummary[];
  recentAgent?: AgentId;
}

/** Incremental session-summary patch for HostSnapshot updates (bridge→DO and DO→client). */
export interface SnapshotPatchData {
  updatedAt: number;
  upserts: SessionSummary[];
  removedIds: string[];
  agents?: HostSnapshot['agents'];
  recentAgent?: HostSnapshot['recentAgent'];
  hostName?: string;
  bridgeVersion?: string;
  online?: boolean;
}

export interface StatePatch extends SnapshotPatchData {
  baseSeq: number;
  seq: number;
}

export interface DesktopImageRef {
  path: string;
  mimeType: string;
  name?: string;
}

export interface SendMessagePayload {
  sessionId: string;
  text: string;
  modelId?: string;
  effort?: string;
  permissionModeId?: string;
  images?: Array<{ mimeType: string; base64: string; name?: string }>;
  /** Unlimited images pre-uploaded to Windows desktop disk via /api/uploads/* (bypasses DO 1 MiB WS limit!) */
  desktopImages?: DesktopImageRef[];
  /** Client-generated idempotency key so retries after a lost response never duplicate a send. */
  clientMsgId?: string;
  /** Hidden bridge auto-resume request: adapters use their synthetic resume prompt and hide its user bubble. */
  autoResume?: boolean;
}

export interface EditMessagePayload {
  sessionId: string;
  /** Message ID from SessionDetail.messages (the user message being edited) */
  messageId: string;
  /** Replacement text to send after rewinding the conversation to this message */
  text: string;
  /** Optional composer selections to use for the resent turn */
  modelId?: string;
  effort?: string;
  permissionModeId?: string;
}

export interface CreateSessionPayload {
  agent: AgentId;
  projectId?: string;
  projectPath?: string;
  modelId?: string;
  effort?: string;
  permissionModeId?: string;
  text: string;
  title?: string;
  images?: Array<{ mimeType: string; base64: string; name?: string }>;
  desktopImages?: DesktopImageRef[];
  /** Client-generated idempotency key so retries after a lost response never create duplicate sessions. */
  clientCreateId?: string;
}

export interface AnnotateSessionPayload {
  sessionId: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  /** true = mark as unread, false = mark as read (writes each agent's native read state) */
  unread?: boolean;
  permissionModeId?: string;
}

export interface SideQuestionPayload {
  sessionId: string;
  question: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  modelId?: string;
  effort?: string;
  images?: Array<{ mimeType: string; base64: string; name?: string }>;
  /** Unlimited images pre-uploaded to Windows desktop disk via /api/uploads/* (bypasses DO 1 MiB WS limit!) */
  desktopImages?: DesktopImageRef[];
}

export interface SideQuestionResult {
  answer: string;
  modelLabel?: string;
  synthetic?: boolean;
}

export interface FilePreviewSheetCellStyle {
  /** Bold font */
  b?: boolean;
  /** Fill background color (#RRGGBB) */
  bg?: string;
  /** Font text color (#RRGGBB) */
  fg?: string;
  /** Horizontal alignment */
  a?: 'l' | 'c' | 'r';
}

export interface FilePreviewSheetData {
  name: string;
  rows: string[][];
  totalRows?: number;
  totalCols?: number;
  truncated?: boolean;
  /** 0-indexed merged cell ranges [startRow, startCol, endRow, endCol] */
  merges?: Array<[number, number, number, number]>;
  /** Frozen top rows count from Excel freeze_panes */
  freezeRows?: number;
  /** Frozen left columns count from Excel freeze_panes */
  freezeCols?: number;
  /** Column widths in px */
  colWidths?: number[];
  /** Sparse cell styles keyed by `${rowIdx}:${colIdx}` (0-indexed) */
  styles?: Record<string, FilePreviewSheetCellStyle>;
}

export interface FilePreviewSlideData {
  index: number;
  title?: string;
  lines: string[];
  tables?: string[][][];
  notes?: string;
}

export interface FilePreviewPdfPage {
  page: number;
  mediaId: string;
  thumbUrl: string;
  fullUrl: string;
  width?: number;
  height?: number;
}

export interface FilePreviewResult {
  resolvedPath: string;
  name: string;
  ext: string;
  mimeType: string;
  sizeBytes: number;
  modifiedAt: number;
  kind: 'markdown' | 'code' | 'sheets' | 'slides' | 'pdf' | 'image' | 'binary';
  language?: string;
  text?: string;
  truncated?: boolean;
  lineCount?: number;
  sheets?: FilePreviewSheetData[];
  slides?: FilePreviewSlideData[];
  pdfPageCount?: number;
  pdfPages?: FilePreviewPdfPage[];
  pdfText?: string;
  /** True when pdfPages were rendered by converting an Office document (pptx/docx/xlsx/etc.) to PDF on the desktop. */
  renderedFromOffice?: boolean;
  imageMedia?: { mediaId: string; thumbUrl: string; fullUrl: string };
  note?: string;
}

// --- Bridge <-> Cloud RelayHub WebSocket Protocol ---

export type BridgeToHubMessage =
  | {
      type: 'hello';
      hostName: string;
      bridgeVersion: string;
      updatedAt: number;
      capabilities?: { multiSubscribe?: boolean };
    }
  | { type: 'snapshot'; snapshot: HostSnapshot }
  | { type: 'snapshot_patch'; baseUpdatedAt: number; patch: SnapshotPatchData }
  | { type: 'session_update'; detail: SessionDetail }
  | { type: 'session_read'; sessionId: string; ts: number }
  | { type: 'alert_event'; event: BridgeAlertEvent }
  | { type: 'rpc_response'; reqId: string; ok: boolean; data?: unknown; error?: string }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number };

export type HubToBridgeMessage =
  | { type: 'rpc_request'; reqId: string; method: BridgeRpcMethod; params: unknown }
  | { type: 'hub_hello'; capabilities?: { snapshotPatch?: boolean } }
  | { type: 'request_snapshot' }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number };

export type BridgeRpcMethod =
  | 'refresh_snapshot'
  | 'get_session_detail'
  | 'get_step_detail'
  | 'get_media'
  | 'send_message'
  | 'create_session'
  | 'cancel_turn'
  | 'answer_question'
  | 'edit_message'
  | 'annotate_session'
  | 'delete_session'
  | 'subscribe_session'
  | 'subscribe_sessions'
  | 'mark_session_read'
  | 'mark_sessions_read'
  | 'ask_side_question'
  | 'set_permission_mode'
  | 'list_folders'
  | 'create_folder'
  | 'create_project'
  | 'file_preview'
  | 'file_pdf_page'
  | 'file_pdf_pages'
  | 'file_download_prep'
  | 'upload_start'
  | 'upload_chunk'
  | 'upload_finish'
  | 'upload_abort'
  | 'upload_pull_r2';

// --- Client PWA <-> Cloud RelayHub WebSocket Protocol ---

export type HubToClientMessage =
  | { type: 'state'; snapshot: HostSnapshot | null; bridgeOnline: boolean; cachedAt: number | null; seq?: number }
  | { type: 'state_patch'; patch: StatePatch; bridgeOnline: boolean; cachedAt: number | null }
  | { type: 'session_update'; detail: SessionDetail }
  | { type: 'session_read'; sessionId: string; ts: number }
  | { type: 'sessions_read'; sessionIds: string[]; ts: number }
  | { type: 'alert_event'; event: BridgeAlertEvent }
  | { type: 'bridge_status'; online: boolean; updatedAt: number }
  | { type: 'pong'; ts: number };

export type ClientToHubMessage =
  | { type: 'subscribe'; sessionId: string | null }
  | { type: 'mark_read'; sessionId: string }
  | { type: 'client_caps'; statePatches?: boolean }
  | { type: 'resync' }
  | { type: 'ping'; ts: number };
