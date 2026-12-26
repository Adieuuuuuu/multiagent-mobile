import fs from 'node:fs';
import { extractUploadedFilesFromText, extractUploadedVideosFromText } from '../../shared/format.js';
import type { ChatMessage } from '../../shared/protocol.js';
import { isAllowedUploadPath } from './config.js';
import { mediaStore } from './media-store.js';

/** Build video attachments from mobile-uploaded desktop video path markers embedded in user prompts. */
export function buildVideoAttachmentsFromText(text: string): NonNullable<ChatMessage['attachments']> {
  const out: NonNullable<ChatMessage['attachments']> = [];
  if (!text) return out;
  for (const ref of extractUploadedVideosFromText(text)) {
    const reg = mediaStore.registerVideoFile(ref.path, ref.mimeType, ref.name, ref.durationSec);
    if (!reg) continue;
    out.push({
      kind: 'video',
      mimeType: reg.mimeType,
      mediaId: reg.mediaId,
      thumbUrl: reg.thumbUrl,
      name: ref.name || '视频',
      sizeBytes: reg.sizeBytes,
      durationSec: ref.durationSec,
    });
  }
  return out;
}

/** Build file attachments from mobile-uploaded desktop/inline file markers embedded in user prompts. */
export function buildFileAttachmentsFromText(text: string): NonNullable<ChatMessage['attachments']> {
  const out: NonNullable<ChatMessage['attachments']> = [];
  if (!text) return out;
  for (const ref of extractUploadedFilesFromText(text)) {
    let sizeBytes = ref.sizeBytes;
    if (ref.path && isAllowedUploadPath(ref.path)) {
      try {
        const st = fs.statSync(ref.path);
        if (st.isFile()) sizeBytes = st.size;
      } catch {
        // Keep parsed metadata size for historic messages even if the file was later moved/removed.
      }
    }
    out.push({
      kind: 'file',
      mimeType: ref.mimeType || 'application/octet-stream',
      name: ref.name || '文件',
      ...(sizeBytes ? { sizeBytes } : {}),
      ...(ref.path ? { sourcePath: ref.path } : {}),
    });
  }
  return out;
}

/** Build both video and file attachments from mobile-uploaded markers embedded in user prompts. */
export function buildUploadedAttachmentsFromText(text: string): NonNullable<ChatMessage['attachments']> {
  if (!text) return [];
  return [...buildVideoAttachmentsFromText(text), ...buildFileAttachmentsFromText(text)];
}
