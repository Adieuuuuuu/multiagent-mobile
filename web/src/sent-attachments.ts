import { normalizeUploadedImageDisplayText } from '@shared/format';
import type { ChatMessage, SessionDetail } from '@shared/protocol';

/** Local preview for a just-sent message, kept until the bridge detail carries its own attachments. */
export interface SentAttachmentOverlay {
  id: string;
  sentText: string;
  hasAttachments: boolean;
  attachments: NonNullable<ChatMessage['attachments']>;
  sentAt: number;
  /** SessionDetail.totalMessages before this send; candidates at or after it are new messages. */
  preSendTotal: number;
  /** Soft expiry for reusing local preview dataUrls over bridge-provided attachments. */
  expiresAt: number;
}

const SOFT_MERGE_TTL_MS = 60_000;
const NO_MATCH_TTL_MS = 5 * 60_000;
const HARD_TTL_MS = 30 * 60_000;

export function findSentUserMessageIndex(
  messages: ChatMessage[],
  match: {
    sentText: string;
    hasAttachments: boolean;
    preSendTotal: number;
    oldestIndex?: number;
  },
  claimed?: Set<number>
): number {
  const target = normalizeUploadedImageDisplayText(match.sentText);
  const oldest = match.oldestIndex ?? 0;
  for (let i = 0; i < messages.length; i++) {
    if (claimed?.has(i)) continue;
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (oldest + i < match.preSendTotal) continue;
    const norm = normalizeUploadedImageDisplayText(m.content);
    if (target) {
      if (norm === target || (target.length > 24 && norm.includes(target.slice(0, 60)))) return i;
    } else if (match.hasAttachments) {
      return i;
    }
  }
  return -1;
}

/**
 * Pre-send message-count baseline for reconciliation. Optimistic user bubbles (`opt-*`) are shown
 * immediately while `totalMessages` still reflects the last server detail; count them so a second
 * quick send of the same short text never treats the first send's message as its own confirmation.
 */
export function computeSendBaseline(detail: SessionDetail | null | undefined): number {
  if (!detail) return 0;
  let optimistic = 0;
  for (const m of detail.messages) {
    if (m.role === 'user' && m.id.startsWith('opt-')) optimistic += 1;
  }
  return detail.totalMessages + optimistic;
}

/** True when a fresh detail already contains the message we tried to send (response was lost after accept). */
export function detailConfirmsUserSend(
  detail: SessionDetail,
  opts: {
    text: string;
    hasAttachments: boolean;
    preSendTotal: number;
    sendStartedAt: number;
    autoResume: boolean;
  }
): boolean {
  if (opts.autoResume) {
    if (
      detail.summary.status === 'running' ||
      detail.summary.status === 'waiting' ||
      detail.summary.status === 'cancelling' ||
      detail.summary.autoResumePending
    ) {
      return true;
    }
    // Hidden resume messages are synthetic and filtered from `messages`; compare total counts instead.
    return detail.totalMessages > opts.preSendTotal;
  }
  const oldest = detail.oldestIndex ?? 0;
  const norm = (s: string) => normalizeUploadedImageDisplayText(s).replace(/\s+/g, ' ').trim();
  const target = norm(opts.text);
  if (!target && !opts.hasAttachments) return false;
  for (let i = 0; i < detail.messages.length; i++) {
    const m = detail.messages[i];
    if (m.role !== 'user') continue;
    // Only messages strictly after the pre-send baseline count, so an earlier identical/related
    // message (e.g. two quick "ok" sends) can never confirm a send that actually failed.
    if (oldest + i < opts.preSendTotal) continue;
    // Wide past tolerance absorbs phone/desktop clock drift; a far-future timestamp belongs to a
    // later unrelated message (e.g. sent from another device) and must not confirm this send.
    if (m.timestamp > 0 && m.timestamp < opts.sendStartedAt - 60_000) continue;
    if (m.timestamp > 0 && m.timestamp > opts.sendStartedAt + 120_000) continue;
    if (!target) return true;
    const content = norm(m.content);
    if (content === target) return true;
    if (target.length > 24 && content.includes(target.slice(0, 60))) return true;
  }
  return false;
}

function mergeAttachmentLists(
  existing: NonNullable<ChatMessage['attachments']>,
  optimistic: NonNullable<ChatMessage['attachments']>
): { merged: NonNullable<ChatMessage['attachments']>; changed: boolean } {
  const count = Math.max(existing.length, optimistic.length);
  let changed = false;
  const merged: NonNullable<ChatMessage['attachments']> = [];
  for (let i = 0; i < count; i++) {
    const cur = existing[i];
    const opt = optimistic[i];
    if (cur && opt) {
      const dataUrl = opt.dataUrl || cur.dataUrl;
      const optName = opt.name && opt.name !== '图片附件' ? opt.name : undefined;
      const name = optName || cur.name || opt.name;
      if (dataUrl !== cur.dataUrl || name !== cur.name) changed = true;
      merged.push({ ...cur, dataUrl, name });
    } else if (cur) {
      merged.push(cur);
    } else if (opt) {
      merged.push(opt);
      changed = true;
    }
  }
  return { merged, changed };
}

function hasBridgeAttachments(attachments: NonNullable<ChatMessage['attachments']>): boolean {
  return (
    attachments.length > 0 &&
    attachments.every((att) =>
      att.kind === 'file'
        ? Boolean(att.name || att.sourcePath)
        : Boolean(att.mediaId || att.thumbUrl || att.fullUrl || att.dataUrl)
    )
  );
}

/**
 * Re-apply local previews for recent sends across every incoming SessionDetail snapshot.
 * Overlays are matched one-to-one against new user messages by text (or image-only sends) in
 * chronological order, so repeated captions and multiple consecutive sends never steal images.
 */
export function applySentAttachmentOverlays(
  detail: SessionDetail,
  overlays: SentAttachmentOverlay[],
  now = Date.now()
): { detail: SessionDetail; overlays: SentAttachmentOverlay[] } {
  if (overlays.length === 0) return { detail, overlays };
  const ordered = [...overlays].sort((a, b) => a.sentAt - b.sentAt);
  const claimed = new Set<number>();
  const messages = [...detail.messages];
  let changed = false;
  const kept: SentAttachmentOverlay[] = [];
  for (const overlay of ordered) {
    if (now - overlay.sentAt > HARD_TTL_MS) continue;
    const idx = findSentUserMessageIndex(
      messages,
      {
        sentText: overlay.sentText,
        hasAttachments: overlay.hasAttachments,
        preSendTotal: overlay.preSendTotal,
        oldestIndex: detail.oldestIndex,
      },
      claimed
    );
    if (idx < 0) {
      if (now - overlay.sentAt <= NO_MATCH_TTL_MS) kept.push(overlay);
      continue;
    }
    claimed.add(idx);
    const msg = messages[idx];
    const existing = msg.attachments || [];
    const { merged, changed: msgChanged } = mergeAttachmentLists(existing, overlay.attachments);
    if (msgChanged && merged.length > 0) {
      messages[idx] = { ...msg, attachments: merged };
      changed = true;
    }
    if (!hasBridgeAttachments(existing)) {
      // Bridge detail still has no attachments (e.g. old bridge or registration lag): keep the local
      // preview alive beyond the soft window so the image and hidden path marker never disappear.
      kept.push({ ...overlay, expiresAt: Math.max(overlay.expiresAt, now + SOFT_MERGE_TTL_MS) });
    } else if (now <= overlay.expiresAt) {
      kept.push(overlay);
    }
  }
  return { detail: changed ? { ...detail, messages } : detail, overlays: kept };
}
