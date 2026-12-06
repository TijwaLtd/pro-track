import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import { Alert, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LATEST_SCHEMA_VERSION } from '../db/migrations';
import {
  getBackupSettings,
  getDefaultReminder,
  getLockTimeout,
  getWeekStartPref,
  setDefaultReminder,
  setLockTimeout,
  setWeekStartPref,
  type BackupSettings,
  type DefaultReminder,
  type LockTimeout,
  type WeekStart,
} from '../db/repositories/settings';
import { seedDemoData } from '../db/seed';
import {
  createBackup,
  inspectBackup,
  pickBackupFile,
  restoreBackup,
} from '../features/backup/backup';
import {
  connectGoogleAccount,
  disconnectGoogleAccount,
  downloadDriveBackup,
  listDriveBackups,
  uploadBackupToDrive,
  type DriveBackupEntry,
} from '../features/backup/googleDrive';
import {
  copySafBackupToCache,
  listFolderBackups,
  pickBackupFolder,
  saveBackupToFolder,
  type LocalFolderEntry,
} from '../features/backup/localFolder';
import { formatByteSize } from '../features/backup/naming';
import { colors, radii, spacing } from '../theme/tokens';
import { AppText } from './ui/Text';

interface SettingsSheetProps {
  visible: boolean;
  onClose: () => void;
  onChanged?: () => void;
}

type RestorePickerState =
  | { source: 'folder'; items: LocalFolderEntry[] }
  | { source: 'drive'; items: DriveBackupEntry[] }
  | null;

function formatTimestamp(iso: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'Never' : d.toLocaleString();
}

function OptionRow<T extends string>({
  label,
  options,
  value,
  onSelect,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onSelect: (v: T) => void;
}) {
  return (
    <View style={styles.optionRow}>
      <AppText type="body" color="textPrimary">{label}</AppText>
      <View style={styles.optionBtns}>
        {options.map((o) => (
          <Pressable
            key={o.value}
            onPress={() => onSelect(o.value)}
            style={[styles.optionBtn, value === o.value && styles.optionBtnActive]}
            accessibilityRole="button"
            accessibilityState={{ selected: value === o.value }}
            accessibilityLabel={`${label}: ${o.label}`}
          >
            <AppText type="label" color={value === o.value ? colors.onAccent : 'textPrimary'}>{o.label}</AppText>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** Settings sheet per design/sheets.json#settings with local folder + Google Drive backup. */
export function SettingsSheet({ visible, onClose, onChanged }: SettingsSheetProps) {
  const [lockTimeout, setLock] = useState<LockTimeout>(getLockTimeout());
  const [weekStart, setWeek] = useState<WeekStart>(getWeekStartPref());
  const [reminder, setReminder] = useState<DefaultReminder>(getDefaultReminder());
  const [backupPrefs, setBackupPrefs] = useState<BackupSettings>(getBackupSettings());
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [restorePicker, setRestorePicker] = useState<RestorePickerState>(null);

  const backupBusy = busyLabel !== null;

  const refreshPrefs = () => {
    setLock(getLockTimeout());
    setWeek(getWeekStartPref());
    setReminder(getDefaultReminder());
    setBackupPrefs(getBackupSettings());
  };

  /** Validate any local file:// zip URI and prompt for destructive confirmation. */
  const confirmAndRestoreFile = async (zipUri: string, cleanupTempFile: boolean) => {
    const cleanup = () => {
      if (cleanupTempFile) void FileSystem.deleteAsync(zipUri, { idempotent: true }).catch(() => {});
    };
    try {
      const preview = await inspectBackup(zipUri);
      const created = preview.manifest.createdAt
        ? new Date(preview.manifest.createdAt).toLocaleString()
        : 'unknown date';
      Alert.alert(
        'Restore backup?',
        `Backup from ${created} (schema v${preview.manifest.schemaVersion}, ${preview.evidenceCount} evidence file${preview.evidenceCount === 1 ? '' : 's'}).\n\nThis will replace ALL data on this device.`,
        [
          { text: 'Cancel', style: 'cancel', onPress: cleanup },
          {
            text: 'Restore',
            style: 'destructive',
            onPress: () => {
              void (async () => {
                setBusyLabel('Restoring backup…');
                try {
                  await restoreBackup(zipUri);
                  refreshPrefs();
                  Alert.alert('Restore complete', 'Your backup has been restored.');
                  onChanged?.();
                } catch (e) {
                  Alert.alert('Restore failed', e instanceof Error ? e.message : 'Could not restore backup.');
                } finally {
                  cleanup();
                  setBusyLabel(null);
                }
              })();
            },
          },
        ],
      );
    } catch (e) {
      cleanup();
      Alert.alert('Invalid backup', e instanceof Error ? e.message : 'Could not read backup.');
    }
  };

  /* --------------------------- local SAF folder ---------------------------- */

  const onChooseFolder = async () => {
    setBusyLabel('Selecting folder…');
    try {
      const picked = await pickBackupFolder();
      if (picked) refreshPrefs();
    } catch (e) {
      Alert.alert('Folder unavailable', e instanceof Error ? e.message : 'Could not select backup folder.');
    } finally {
      setBusyLabel(null);
    }
  };

  const onBackupToFolder = async () => {
    let folderUri = backupPrefs.backupFolderUri;
    if (!folderUri) {
      const picked = await pickBackupFolder().catch(() => null);
      if (!picked) return;
      folderUri = picked.uri;
      refreshPrefs();
    }
    setBusyLabel('Saving to folder…');
    try {
      await saveBackupToFolder(folderUri);
      refreshPrefs();
      Alert.alert('Backup saved', 'Your backup zip was saved to your backup folder.');
    } catch (e) {
      Alert.alert('Folder backup failed', e instanceof Error ? e.message : 'Could not write to backup folder.');
    } finally {
      setBusyLabel(null);
    }
  };

  const onBrowseFolderBackups = async () => {
    let folderUri = backupPrefs.backupFolderUri;
    if (!folderUri) {
      const picked = await pickBackupFolder().catch(() => null);
      if (!picked) return;
      folderUri = picked.uri;
      refreshPrefs();
    }
    setBusyLabel('Reading backup folder…');
    try {
      const items = await listFolderBackups(folderUri);
      if (items.length === 0) {
        Alert.alert('No backups found', 'No ProTrack backup files were found in the selected folder.');
        return;
      }
      setRestorePicker({ source: 'folder', items });
    } catch (e) {
      Alert.alert('Could not read folder', e instanceof Error ? e.message : 'Please select the backup folder again.');
    } finally {
      setBusyLabel(null);
    }
  };

  /* ----------------------------- Google Drive ------------------------------ */

  const onGoogleAccountPress = async () => {
    if (backupPrefs.googleAccountEmail) {
      Alert.alert('Google account', backupPrefs.googleAccountEmail, [
        {
          text: 'Switch account',
          onPress: () => {
            void (async () => {
              setBusyLabel('Connecting Google account…');
              try {
                await disconnectGoogleAccount();
                await connectGoogleAccount();
                refreshPrefs();
              } catch (e) {
                Alert.alert('Google Sign-In failed', e instanceof Error ? e.message : 'Could not switch account.');
              } finally {
                setBusyLabel(null);
              }
            })();
          },
        },
        {
          text: 'Disconnect',
          style: 'destructive',
          onPress: () => {
            void disconnectGoogleAccount().then(refreshPrefs);
          },
        },
        { text: 'Cancel', style: 'cancel' },
      ]);
      return;
    }

    setBusyLabel('Connecting Google account…');
    try {
      await connectGoogleAccount();
      refreshPrefs();
    } catch (e) {
      Alert.alert('Google Sign-In failed', e instanceof Error ? e.message : 'Could not connect Google account.');
    } finally {
      setBusyLabel(null);
    }
  };

  const onBackupToDrive = async () => {
    setBusyLabel('Backing up to Google Drive…');
    try {
      await uploadBackupToDrive();
      refreshPrefs();
      Alert.alert('Drive backup complete', 'Your data and evidence are backed up to your Google Drive.');
    } catch (e) {
      Alert.alert('Google Drive backup failed', e instanceof Error ? e.message : 'Could not upload backup.');
    } finally {
      setBusyLabel(null);
    }
  };

  const onBrowseDriveBackups = async () => {
    setBusyLabel('Checking Google Drive…');
    try {
      const items = await listDriveBackups();
      refreshPrefs();
      if (items.length === 0) {
        Alert.alert('No Drive backups', 'No ProTrack backups were found on this Google account.');
        return;
      }
      setRestorePicker({ source: 'drive', items });
    } catch (e) {
      Alert.alert('Google Drive error', e instanceof Error ? e.message : 'Could not list backups.');
    } finally {
      setBusyLabel(null);
    }
  };

  /* --------------------------- manual zip file ----------------------------- */

  const onExport = async () => {
    setBusyLabel('Exporting zip…');
    try {
      const zipUri = await createBackup();
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(zipUri, {
          mimeType: 'application/zip',
          dialogTitle: 'Export ProTrack backup',
          UTI: 'public.zip',
        });
      } else {
        Alert.alert('Backup created', `Saved to ${zipUri}`);
      }
    } catch (e) {
      Alert.alert('Export failed', e instanceof Error ? e.message : 'Could not create backup.');
    } finally {
      setBusyLabel(null);
    }
  };

  const onRestoreFile = async () => {
    const zipUri = await pickBackupFile();
    if (!zipUri) return;
    setBusyLabel('Inspecting backup…');
    try {
      await confirmAndRestoreFile(zipUri, false);
    } finally {
      setBusyLabel(null);
    }
  };

  const onPickSnapshot = async (id: string, source: 'folder' | 'drive') => {
    setRestorePicker(null);
    setBusyLabel(source === 'drive' ? 'Downloading backup…' : 'Reading backup…');
    try {
      const cacheUri = source === 'drive'
        ? await downloadDriveBackup(id)
        : await copySafBackupToCache(id);
      setBusyLabel(null);
      await confirmAndRestoreFile(cacheUri, true);
    } catch (e) {
      setBusyLabel(null);
      Alert.alert('Could not load backup', e instanceof Error ? e.message : 'Failed to load backup.');
    }
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView style={styles.root} edges={['bottom']}>
        <View style={styles.handle} />
        <AppText type="heading" style={styles.title}>Settings</AppText>

        <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
          <OptionRow
            label="Lock after"
            value={lockTimeout}
            options={[
              { value: 'immediately', label: 'Immediately' },
              { value: '30s', label: '30 seconds' },
              { value: '1m', label: '1 minute' },
              { value: '5m', label: '5 minutes' },
            ]}
            onSelect={(v) => { setLockTimeout(v); setLock(v); onChanged?.(); }}
          />
          <OptionRow
            label="Week starts on"
            value={weekStart}
            options={[
              { value: 'monday', label: 'Mon' },
              { value: 'sunday', label: 'Sun' },
            ]}
            onSelect={(v) => { setWeekStartPref(v); setWeek(v); onChanged?.(); }}
          />
          <OptionRow
            label="Default reminder"
            value={reminder}
            options={[
              { value: 'at_due', label: 'At due time' },
              { value: '1h', label: '1 hour before' },
              { value: '1d', label: '1 day before' },
            ]}
            onSelect={(v) => { setDefaultReminder(v); setReminder(v); onChanged?.(); }}
          />

          <AppText type="label" color="textSecondary" style={styles.sectionLabel}>GOOGLE DRIVE BACKUP</AppText>
          <Pressable
            onPress={() => void onGoogleAccountPress()}
            disabled={backupBusy}
            style={styles.actionRow}
            accessibilityRole="button"
            accessibilityLabel="Google account"
          >
            <AppText type="body" color="textPrimary">
              {backupPrefs.googleAccountEmail ? 'Google account' : 'Connect Google account'}
            </AppText>
            <AppText type="caption" color="textSecondary">
              {backupPrefs.googleAccountEmail ?? 'Use your existing Google account for private appData backups'}
            </AppText>
          </Pressable>
          <Pressable
            onPress={() => void onBackupToDrive()}
            disabled={backupBusy}
            style={styles.actionRow}
            accessibilityRole="button"
            accessibilityLabel="Back up to Google Drive"
          >
            <AppText type="body" color="textPrimary">Back up to Google Drive</AppText>
            <AppText type="caption" color="textSecondary">
              {busyLabel ?? `Last Drive backup: ${formatTimestamp(backupPrefs.lastDriveBackupAt)}`}
            </AppText>
          </Pressable>
          <Pressable
            onPress={() => void onBrowseDriveBackups()}
            disabled={backupBusy}
            style={styles.actionRow}
            accessibilityRole="button"
            accessibilityLabel="Restore from Google Drive"
          >
            <AppText type="body" color="textPrimary">Restore from Google Drive</AppText>
            <AppText type="caption" color="textSecondary">Recover projects and evidence from your Google account</AppText>
          </Pressable>

          {Platform.OS === 'android' ? (
            <>
              <AppText type="label" color="textSecondary" style={styles.sectionLabel}>PHONE FOLDER BACKUP</AppText>
              <Pressable
                onPress={() => void onChooseFolder()}
                disabled={backupBusy}
                style={styles.actionRow}
                accessibilityRole="button"
                accessibilityLabel="Choose backup folder"
              >
                <AppText type="body" color="textPrimary">
                  {backupPrefs.backupFolderLabel ? 'Backup folder' : 'Choose backup folder'}
                </AppText>
                <AppText type="caption" color="textSecondary">
                  {backupPrefs.backupFolderLabel ?? 'Pick a folder on this phone (survives app reinstalls)'}
                </AppText>
              </Pressable>
              <Pressable
                onPress={() => void onBackupToFolder()}
                disabled={backupBusy}
                style={styles.actionRow}
                accessibilityRole="button"
                accessibilityLabel="Back up to folder"
              >
                <AppText type="body" color="textPrimary">Back up to folder</AppText>
                <AppText type="caption" color="textSecondary">
                  {busyLabel ?? `Last folder backup: ${formatTimestamp(backupPrefs.lastLocalBackupAt)}`}
                </AppText>
              </Pressable>
              <Pressable
                onPress={() => void onBrowseFolderBackups()}
                disabled={backupBusy}
                style={styles.actionRow}
                accessibilityRole="button"
                accessibilityLabel="Restore from folder"
              >
                <AppText type="body" color="textPrimary">Restore from folder</AppText>
                <AppText type="caption" color="textSecondary">Pick a saved snapshot from your backup folder</AppText>
              </Pressable>
            </>
          ) : null}

          <AppText type="label" color="textSecondary" style={styles.sectionLabel}>FILE EXPORT & DATA</AppText>
          <Pressable
            onPress={() => void onExport()}
            disabled={backupBusy}
            style={styles.actionRow}
            accessibilityRole="button"
            accessibilityLabel="Export backup file"
          >
            <AppText type="body" color="textPrimary">Export backup file</AppText>
            <AppText type="caption" color="textSecondary">
              {busyLabel ?? 'Creates a zip of data and evidence you can save or share'}
            </AppText>
          </Pressable>
          <Pressable
            onPress={() => void onRestoreFile()}
            disabled={backupBusy}
            style={styles.actionRow}
            accessibilityRole="button"
            accessibilityLabel="Restore from file"
          >
            <AppText type="body" color="textPrimary">Restore from file</AppText>
            <AppText type="caption" color="textSecondary">Replace all local data with a picked .zip file</AppText>
          </Pressable>
          <Pressable
            onPress={() => {
              if (seedDemoData()) {
                Alert.alert('Demo data loaded', 'The sample maize project was added.');
                onChanged?.();
              } else {
                Alert.alert('Nothing to seed', 'Demo data only loads when there are no projects yet.');
              }
            }}
            style={styles.actionRow}
            accessibilityRole="button"
            accessibilityLabel="Load demo data"
          >
            <AppText type="body" color="textPrimary">Load demo data</AppText>
            <AppText type="caption" color="textSecondary">Adds the sample maize project (empty database only)</AppText>
          </Pressable>

          <View style={styles.optionRow}>
            <AppText type="body" color="textPrimary">About</AppText>
            <AppText type="caption" color="textSecondary">
              ProTrack v{Constants.expoConfig?.version ?? '1.0.0'} · schema v{LATEST_SCHEMA_VERSION}
            </AppText>
          </View>
        </ScrollView>

        <Pressable onPress={onClose} style={styles.closeBtn} accessibilityRole="button" accessibilityLabel="Close settings">
          <AppText type="label" color={colors.accent}>DONE</AppText>
        </Pressable>
      </SafeAreaView>

      {/* Backup snapshot chooser modal (for Drive & SAF folder) */}
      <Modal
        visible={restorePicker !== null}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setRestorePicker(null)}
      >
        <SafeAreaView style={styles.root} edges={['bottom']}>
          <View style={styles.handle} />
          <AppText type="heading" style={styles.title}>
            {restorePicker?.source === 'drive' ? 'Google Drive backups' : 'Folder backups'}
          </AppText>
          <ScrollView contentContainerStyle={styles.scrollContent}>
            {restorePicker?.items.map((item) => {
              const createdText =
                'createdAt' in item && item.createdAt ? formatTimestamp(item.createdAt) : item.name;
              const sizeText = 'sizeBytes' in item ? formatByteSize(item.sizeBytes) : '';
              return (
                <Pressable
                  key={item.id}
                  onPress={() => void onPickSnapshot(item.id, restorePicker.source)}
                  style={styles.snapshotRow}
                  accessibilityRole="button"
                  accessibilityLabel={`Restore ${item.name}`}
                >
                  <AppText type="body" color="textPrimary">{createdText}</AppText>
                  <AppText type="caption" color="textSecondary">
                    {item.name}{sizeText ? ` · ${sizeText}` : ''}
                  </AppText>
                </Pressable>
              );
            })}
          </ScrollView>
          <Pressable
            onPress={() => setRestorePicker(null)}
            style={styles.closeBtn}
            accessibilityRole="button"
            accessibilityLabel="Cancel restore selection"
          >
            <AppText type="label" color={colors.textSecondary}>CANCEL</AppText>
          </Pressable>
        </SafeAreaView>
      </Modal>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.surface, paddingHorizontal: spacing.xl, paddingTop: spacing.xl },
  handle: { width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border, alignSelf: 'center', marginBottom: spacing.sm },
  title: { marginBottom: spacing.md },
  scrollContent: { gap: spacing.lg, paddingBottom: spacing.xl },
  optionRow: { gap: spacing.sm },
  optionBtns: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  optionBtn: {
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    minHeight: 40,
    justifyContent: 'center',
  },
  optionBtnActive: { backgroundColor: colors.textPrimary, borderColor: colors.textPrimary },
  sectionLabel: { letterSpacing: 1, marginTop: spacing.sm },
  actionRow: { gap: spacing.xs, minHeight: 48, justifyContent: 'center' },
  snapshotRow: {
    gap: spacing.xs,
    minHeight: 56,
    justifyContent: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    paddingVertical: spacing.sm,
  },
  closeBtn: { alignItems: 'center', paddingVertical: spacing.md },
});
