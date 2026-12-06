/**
 * Pure naming, label, and retention helpers for ProTrack backup snapshots.
 * Kept free of native imports so they can be unit-tested in Jest.
 */

export const BACKUP_FILE_PREFIX = 'ProTrack-backup-';
export const MAX_RETAINED_BACKUPS = 5;

export interface NamedBackup {
  id: string;
  name: string;
  createdAt?: string | null;
}

/** Extract the filename from a file:// or Android SAF content:// URI. */
export function fileNameFromUri(uri: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(uri);
    } catch {
      return uri;
    }
  })();
  const segment = decoded.split('/').pop() ?? decoded;
  const colonIdx = segment.lastIndexOf(':');
  return colonIdx >= 0 ? segment.slice(colonIdx + 1) : segment;
}

/** Produce a friendly folder label from an Android SAF directory URI. */
export function folderLabelFromSafUri(uri: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(uri);
    } catch {
      return uri;
    }
  })();
  const marker = '/tree/';
  const idx = decoded.indexOf(marker);
  if (idx < 0) return decoded || 'Selected folder';
  const raw = decoded.slice(idx + marker.length);
  const colon = raw.indexOf(':');
  const path = colon >= 0 ? raw.slice(colon + 1) : raw;
  return path.replace(/\/+$/, '') || 'Selected folder';
}

export function isProTrackBackupName(name: string): boolean {
  return /^ProTrack-backup-.+\.zip$/i.test(name);
}

/** Format a ProTrack backup filename without extension (SAF adds/uses mime type). */
export function backupBaseName(date: Date = new Date()): string {
  const stamp = date.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${BACKUP_FILE_PREFIX}${stamp}`;
}

/**
 * Given a list of ProTrack backup entries, sort newest-first (by createdAt if present,
 * otherwise lexicographically by filename timestamp) and return entries exceeding `keep`.
 */
export function selectPrunableBackups<T extends NamedBackup>(
  entries: readonly T[],
  keep: number = MAX_RETAINED_BACKUPS,
): T[] {
  const sorted = [...entries].sort((a, b) => {
    const ka = a.createdAt || a.name;
    const kb = b.createdAt || b.name;
    return kb.localeCompare(ka);
  });
  return sorted.slice(Math.max(0, keep));
}

export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
