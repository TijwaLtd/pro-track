import * as FileSystem from 'expo-file-system/legacy';

import { updateBackupSettings } from '../../db/repositories/settings';
import { createBackup } from './backup';
import {
  backupBaseName,
  fileNameFromUri,
  folderLabelFromSafUri,
  isProTrackBackupName,
  MAX_RETAINED_BACKUPS,
  selectPrunableBackups,
  type NamedBackup,
} from './naming';

const { StorageAccessFramework } = FileSystem;

export interface LocalFolderEntry extends NamedBackup {
  uri: string;
}

/**
 * Prompt the user to choose a persistent folder via Android Storage Access Framework
 * (e.g. Documents/ProTrack Backups) and store its URI + display label in settings.
 */
export async function pickBackupFolder(): Promise<{ uri: string; label: string } | null> {
  const perm = await StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!perm.granted || !perm.directoryUri) return null;
  const label = folderLabelFromSafUri(perm.directoryUri);
  updateBackupSettings({
    backupFolderUri: perm.directoryUri,
    backupFolderLabel: label,
  });
  return { uri: perm.directoryUri, label };
}

/** List ProTrack backup zip files inside a SAF folder, sorted newest-first. */
export async function listFolderBackups(folderUri: string): Promise<LocalFolderEntry[]> {
  const uris = await StorageAccessFramework.readDirectoryAsync(folderUri);
  const items: LocalFolderEntry[] = [];
  for (const uri of uris) {
    const name = fileNameFromUri(uri);
    if (!isProTrackBackupName(name)) continue;
    items.push({ id: uri, uri, name });
  }
  return items.sort((a, b) => b.name.localeCompare(a.name));
}

/**
 * Create a verified backup zip and write it into the configured SAF folder,
 * keeping at most MAX_RETAINED_BACKUPS snapshots.
 */
export async function saveBackupToFolder(folderUri: string): Promise<{ uri: string; name: string }> {
  const cacheZipUri = await createBackup();
  const baseName = backupBaseName();
  try {
    const b64 = await FileSystem.readAsStringAsync(cacheZipUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const destUri = await StorageAccessFramework.createFileAsync(folderUri, baseName, 'application/zip');
    await StorageAccessFramework.writeAsStringAsync(destUri, b64, {
      encoding: FileSystem.EncodingType.Base64,
    });

    updateBackupSettings({ lastLocalBackupAt: new Date().toISOString() });

    // Best-effort pruning of older snapshots beyond retention limit.
    const all = await listFolderBackups(folderUri).catch(() => []);
    for (const stale of selectPrunableBackups(all, MAX_RETAINED_BACKUPS)) {
      await StorageAccessFramework.deleteAsync(stale.uri, { idempotent: true }).catch(() => {});
    }

    return { uri: destUri, name: `${baseName}.zip` };
  } finally {
    await FileSystem.deleteAsync(cacheZipUri, { idempotent: true }).catch(() => {});
  }
}

/**
 * Copy a SAF-backed zip into app cache so inspectBackup() and restoreBackup()
 * can validate and extract it using standard file:// operations.
 */
export async function copySafBackupToCache(safUri: string): Promise<string> {
  const b64 = await StorageAccessFramework.readAsStringAsync(safUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  const destUri = `${FileSystem.cacheDirectory}restore-saf-${Date.now()}.zip`;
  await FileSystem.writeAsStringAsync(destUri, b64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return destUri;
}
