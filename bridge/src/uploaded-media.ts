import { extractUploadedVideosFromText } from '../../shared/format.js';
import type { ChatMessage } from '../../shared/protocol.js';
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
