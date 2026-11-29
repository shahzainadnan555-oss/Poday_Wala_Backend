/**
 * Media DTO - OWNER: FOUNDATION. `MediaDTO { id, url, mimeType, width, height, size, kind }` (ARCHITECTURE.md §3).
 */
import type { MediaAsset, MediaKind } from '../../lib/db';
import { mediaUrl } from './service';

/** What the API returns for an uploaded image. `url` is ready to use (public or short-lived signed). */
export interface MediaDTO {
  id: string;
  url: string;
  mimeType: string;
  width: number;
  height: number;
  size: number;
  kind: MediaKind;
}

/** Maps a MediaAsset row to its DTO. */
export function toMediaDTO(media: MediaAsset): MediaDTO {
  return {
    id: media.id,
    url: mediaUrl(media),
    mimeType: media.mimeType,
    width: media.width,
    height: media.height,
    size: media.size,
    kind: media.kind,
  };
}
