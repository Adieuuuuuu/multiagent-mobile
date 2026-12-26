import type {
  AgentCapabilities,
  AgentId,
  AnnotateSessionPayload,
  AnswerQuestionPayload,
  BridgeAlertEvent,
  CreateSessionPayload,
  EditMessagePayload,
  ProjectOption,
  SendMessagePayload,
  SessionDetail,
  SessionSummary,
  SideQuestionPayload,
  SideQuestionResult,
} from '../../shared/protocol.js';

export interface GetSessionDetailOptions {
  /** Number of messages to return from the tail (0 or omitted = ALL messages, never silently hiding history). */
  limit?: number;
  /** Optional cursor index to fetch older messages before `beforeIndex`. */
  beforeIndex?: number;
}

export interface AdapterEvents {
  onSessionUpdated: (detail: SessionDetail) => void;
  onSnapshotDirty: () => void;
  onAlertEvent?: (event: BridgeAlertEvent) => void;
  onSessionRead?: (sessionId: string, ts: number) => void;
  /** Optional cheap check so adapters skip expensive streaming detail builds while no phone views the session. */
  isSessionSubscribed?: (sessionId: string) => boolean;
}

export interface DesktopAdapter {
  readonly agent: AgentId;
  start(events: AdapterEvents): Promise<void>;
  stop(): Promise<void>;
  getCapabilities(): Promise<AgentCapabilities>;
  listSessions(): Promise<SessionSummary[]>;
  getSessionDetail(nativeId: string, opts?: GetSessionDetailOptions): Promise<SessionDetail>;
  sendMessage(nativeId: string, payload: SendMessagePayload): Promise<{ sessionId: string; detail?: SessionDetail }>;
  createSession(payload: CreateSessionPayload): Promise<{ sessionId: string; detail?: SessionDetail }>;
  cancelTurn(nativeId: string): Promise<void>;
  /** Submit the user's answer to a pending in-session question / next-step box. */
  answerQuestion?(nativeId: string, payload: AnswerQuestionPayload): Promise<{ detail?: SessionDetail }>;
  /** Rewind from an earlier user message and resend the edited text as that turn's replacement. */
  editMessage?(nativeId: string, payload: EditMessagePayload): Promise<{ detail?: SessionDetail }>;
  annotateSession(nativeId: string, payload: AnnotateSessionPayload): Promise<void>;
  deleteSession(nativeId: string): Promise<void>;
  setPermissionMode?(
    nativeId: string | null,
    permissionModeId: string
  ): Promise<{ permissionModeId: string; label?: string }>;
  askSideQuestion?(nativeId: string, payload: SideQuestionPayload): Promise<SideQuestionResult>;
  markRead?(nativeId: string): Promise<void>;
  /** Optional batch read-sync optimization (one-click mark all as read); fallback is markRead per session. */
  markManyRead?(nativeIds: string[]): Promise<void>;
  /** Prefixed session IDs (e.g. `claude:local_...`) that currently have a turn running. */
  getActiveSessionIds?(): string[];
  /** Watch external (desktop-side) changes for a session; returns an unwatch function. */
  watchSession?(nativeId: string, onChange: () => void): () => void;
  /** Default parent folder for newly created empty projects. */
  getDefaultProjectRoot?(): Promise<string | undefined>;
  /** Register an existing folder, or create a new folder under the default root and register it. */
  createProject?(payload: { folderPath?: string; name?: string }): Promise<ProjectOption>;
}
