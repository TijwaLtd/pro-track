import { GoogleSignin, statusCodes } from '@react-native-google-signin/google-signin';
import * as FileSystem from 'expo-file-system/legacy';

import { updateBackupSettings } from '../../db/repositories/settings';
import { createBackup } from './backup';
import {
  backupBaseName,
  isProTrackBackupName,
  MAX_RETAINED_BACKUPS,
  selectPrunableBackups,
  type NamedBackup,
} from './naming';
import type { BackupProvider } from './provider';

/**
 * Google Drive backup provider using the user's existing Google account
 * and the hidden app-specific `appDataFolder` scope (WhatsApp-style).
 * Strictly user-initiated and one-way (no background sync or conflict resolution).
 */

const DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable';

export interface DriveBackupEntry extends NamedBackup {
  sizeBytes: number | null;
  createdAt: string;
}

class DriveAuthError extends Error {}

let configured = false;

function ensureConfigured(): void {
  if (configured) return;
  const webClientId = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim();
  GoogleSignin.configure({
    scopes: [DRIVE_APPDATA_SCOPE],
    ...(webClientId ? { webClientId } : {}),
  });
  configured = true;
}

function formatGoogleError(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = String((err as { code: unknown }).code);
    if (code === statusCodes.PLAY_SERVICES_NOT_AVAILABLE) {
      return 'Google Play Services is required on this device for Google Drive backup.';
    }
    if (code === statusCodes.SIGN_IN_CANCELLED) {
      return 'Google sign-in was cancelled.';
    }
    if (code === statusCodes.IN_PROGRESS) {
      return 'Google sign-in is already in progress.';
    }
    if (code === '10' || code === 'DEVELOPER_ERROR') {
      return 'Google Sign-In is not configured for this app build signature yet.';
    }
  }
  return err instanceof Error ? err.message : 'Google Drive operation failed.';
}

/** Sign in with the user's Google account and verify Drive appData access. */
export async function connectGoogleAccount(): Promise<{ email: string; name: string | null } | null> {
  ensureConfigured();
  try {
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const res = await GoogleSignin.signIn();
    if (res.type !== 'success') return null;
    await GoogleSignin.getTokens();
    const email = res.data.user.email;
    updateBackupSettings({ googleAccountEmail: email });
    return { email, name: res.data.user.name };
  } catch (err) {
    throw new Error(formatGoogleError(err));
  }
}

export async function disconnectGoogleAccount(): Promise<void> {
  ensureConfigured();
  await GoogleSignin.signOut().catch(() => {});
  updateBackupSettings({ googleAccountEmail: null });
}

async function acquireAccessToken(): Promise<string> {
  ensureConfigured();
  await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });

  if (!GoogleSignin.getCurrentUser()) {
    if (GoogleSignin.hasPreviousSignIn()) {
      const silent = await GoogleSignin.signInSilently().catch(() => null);
      if (silent?.type === 'success') {
        updateBackupSettings({ googleAccountEmail: silent.data.user.email });
      }
    }
  }

  if (!GoogleSignin.getCurrentUser()) {
    const res = await GoogleSignin.signIn();
    if (res.type !== 'success') throw new Error('Google sign-in was cancelled.');
    updateBackupSettings({ googleAccountEmail: res.data.user.email });
  }

  const tokens = await GoogleSignin.getTokens();
  if (!tokens.accessToken) throw new Error('Could not obtain Google Drive access token.');
  return tokens.accessToken;
}

async function withDriveToken<T>(fn: (token: string) => Promise<T>): Promise<T> {
  let token: string;
  try {
    token = await acquireAccessToken();
  } catch (err) {
    throw new Error(formatGoogleError(err));
  }
  try {
    return await fn(token);
  } catch (err) {
    if (err instanceof DriveAuthError) {
      await GoogleSignin.clearCachedAccessToken(token).catch(() => {});
      const refreshed = await GoogleSignin.getTokens();
      return await fn(refreshed.accessToken);
    }
    throw err;
  }
}

async function listDriveBackupsWithToken(token: string): Promise<DriveBackupEntry[]> {
  const params = new URLSearchParams({
    spaces: 'appDataFolder',
    q: 'trashed = false',
    fields: 'files(id,name,size,createdTime)',
    orderBy: 'createdTime desc',
    pageSize: '25',
  });
  const res = await fetch(`${DRIVE_FILES_URL}?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) throw new DriveAuthError('Google session expired.');
  if (!res.ok) throw new Error(`Google Drive list failed (${res.status}).`);

  const json = (await res.json()) as {
    files?: { id?: string; name?: string; size?: string; createdTime?: string }[];
  };
  const entries: DriveBackupEntry[] = [];
  for (const f of json.files ?? []) {
    if (!f.id || !f.name || !isProTrackBackupName(f.name)) continue;
    entries.push({
      id: f.id,
      name: f.name,
      sizeBytes: f.size ? Number(f.size) : null,
      createdAt: f.createdTime ?? '',
    });
  }
  return entries;
}

async function deleteDriveFileWithToken(token: string, fileId: string): Promise<void> {
  await fetch(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});
}

/** List ProTrack backup zips stored in Google Drive appDataFolder, newest-first. */
export async function listDriveBackups(): Promise<DriveBackupEntry[]> {
  return withDriveToken(listDriveBackupsWithToken);
}

/**
 * Create a verified backup zip and stream it into Google Drive's hidden
 * appDataFolder, retaining the latest MAX_RETAINED_BACKUPS snapshots.
 */
export async function uploadBackupToDrive(): Promise<{ name: string }> {
  const zipUri = await createBackup();
  const fileName = `${backupBaseName()}.zip`;

  try {
    return await withDriveToken(async (token) => {
      const initRes = await fetch(DRIVE_UPLOAD_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'application/zip',
        },
        body: JSON.stringify({
          name: fileName,
          parents: ['appDataFolder'],
          mimeType: 'application/zip',
        }),
      });
      if (initRes.status === 401) throw new DriveAuthError('Google session expired.');
      if (!initRes.ok) throw new Error(`Could not start Google Drive upload (${initRes.status}).`);

      const uploadUrl = initRes.headers.get('location') ?? initRes.headers.get('Location');
      if (!uploadUrl) throw new Error('Google Drive did not return an upload URL.');

      const uploadRes = await FileSystem.uploadAsync(uploadUrl, zipUri, {
        httpMethod: 'PUT',
        uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
        headers: { 'Content-Type': 'application/zip' },
      });
      if (uploadRes.status === 401) throw new DriveAuthError('Google session expired.');
      if (uploadRes.status < 200 || uploadRes.status >= 300) {
        throw new Error(`Google Drive upload failed (${uploadRes.status}).`);
      }

      updateBackupSettings({ lastDriveBackupAt: new Date().toISOString() });

      // Best-effort retention pruning beyond MAX_RETAINED_BACKUPS.
      const existing = await listDriveBackupsWithToken(token).catch(() => []);
      for (const stale of selectPrunableBackups(existing, MAX_RETAINED_BACKUPS)) {
        await deleteDriveFileWithToken(token, stale.id);
      }

      return { name: fileName };
    });
  } finally {
    await FileSystem.deleteAsync(zipUri, { idempotent: true }).catch(() => {});
  }
}

/** Download a Drive backup zip to app cache for inspectBackup() / restoreBackup(). */
export async function downloadDriveBackup(fileId: string): Promise<string> {
  const destUri = `${FileSystem.cacheDirectory}restore-drive-${Date.now()}.zip`;
  return withDriveToken(async (token) => {
    const res = await FileSystem.downloadAsync(
      `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`,
      destUri,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (res.status === 401) {
      await FileSystem.deleteAsync(destUri, { idempotent: true }).catch(() => {});
      throw new DriveAuthError('Google session expired.');
    }
    if (res.status < 200 || res.status >= 300) {
      await FileSystem.deleteAsync(destUri, { idempotent: true }).catch(() => {});
      throw new Error(`Could not download backup from Google Drive (${res.status}).`);
    }
    return res.uri;
  });
}

export const googleDriveBackupProvider: BackupProvider = {
  id: 'google-drive',
  displayName: 'Google Drive',
  async exportBackup() {
    await uploadBackupToDrive();
  },
  async restoreBackup() {
    throw new Error('Use listDriveBackups + downloadDriveBackup with user confirmation.');
  },
};
