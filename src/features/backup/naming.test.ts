import { describe, expect, it } from '@jest/globals';

import {
  backupBaseName,
  fileNameFromUri,
  folderLabelFromSafUri,
  formatByteSize,
  isProTrackBackupName,
  selectPrunableBackups,
} from './naming';

describe('backup naming and retention helpers', () => {
  it('extracts filenames from file:// and Android SAF content:// URIs', () => {
    expect(fileNameFromUri('file:///data/cache/ProTrack-backup-2026-12-06T12-00-00.zip')).toBe(
      'ProTrack-backup-2026-12-06T12-00-00.zip',
    );
    expect(
      fileNameFromUri(
        'content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FProTrack/document/primary%3ADocuments%2FProTrack%2FProTrack-backup-2026-12-06T12-00-00.zip',
      ),
    ).toBe('ProTrack-backup-2026-12-06T12-00-00.zip');
  });

  it('formats readable folder labels from SAF URIs', () => {
    expect(
      folderLabelFromSafUri(
        'content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FProTrack%20Backups',
      ),
    ).toBe('Documents/ProTrack Backups');
    expect(folderLabelFromSafUri('content://unknown/root')).toBe('content://unknown/root');
  });

  it('recognizes valid ProTrack backup filenames and builds base names', () => {
    const base = backupBaseName(new Date('2026-12-06T10:15:30.000Z'));
    expect(base).toBe('ProTrack-backup-2026-12-06T10-15-30');
    expect(isProTrackBackupName(`${base}.zip`)).toBe(true);
    expect(isProTrackBackupName('other-file.zip')).toBe(false);
    expect(isProTrackBackupName('ProTrack-backup-2026.txt')).toBe(false);
  });

  it('selects oldest backups beyond retention limit', () => {
    const entries = [
      { id: '1', name: 'ProTrack-backup-2026-01-01T00-00-00.zip' },
      { id: '3', name: 'ProTrack-backup-2026-03-01T00-00-00.zip' },
      { id: '2', name: 'ProTrack-backup-2026-02-01T00-00-00.zip' },
      { id: '5', name: 'ProTrack-backup-2026-05-01T00-00-00.zip' },
      { id: '4', name: 'ProTrack-backup-2026-04-01T00-00-00.zip' },
      { id: '6', name: 'ProTrack-backup-2026-06-01T00-00-00.zip' },
    ];
    const prunable = selectPrunableBackups(entries, 5);
    expect(prunable.map((e) => e.id)).toEqual(['1']);
    expect(selectPrunableBackups(entries.slice(0, 3), 5)).toEqual([]);
  });

  it('formats byte sizes cleanly', () => {
    expect(formatByteSize(null)).toBe('');
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(2048)).toBe('2.0 KB');
    expect(formatByteSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});
