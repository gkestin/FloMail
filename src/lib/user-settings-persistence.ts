import { doc, getDoc, setDoc, onSnapshot, deleteField, Unsubscribe, DocumentData } from 'firebase/firestore';
import { db } from './firebase';
import { AIDraftingPreferences, AIProvider } from '@/types';
import {
  VoiceSettings,
  DEFAULT_VOICE_SETTINGS,
  coerceVoiceSettings,
  migrateLegacyVoiceSettings,
  LEGACY_TTS_STORAGE_KEY,
} from './voice-settings';

export type { VoiceSettings } from './voice-settings';

/**
 * Bumped when stored settings need a one-time migration.
 * 2 = unified voiceSettings; 3 = voice v3 fields (providers, Deepgram voice,
 * interrupt-by-voice, instant commands, timings) filled with their defaults.
 */
export const SETTINGS_VERSION = 3;

export interface UserSettings {
  // AI Settings
  aiProvider: AIProvider;
  aiModel: string;
  aiDraftingPreferences: AIDraftingPreferences;

  // One voice setting shared by read-aloud (TTS) and voice mode.
  // Replaces the former `ttsSettings` (OpenAI voices) and `voiceModeSettings`.
  voiceSettings: VoiceSettings;

  settingsVersion: number;

  // v2 brain for TEXT chat (beta). Off = v1 text paths. Voice mode always uses the brain.
  agentV2?: boolean;
  /** Voice turns: which Claude answers (fast Haiku by default; see lib/agent/models.ts VOICE_MODEL_CHOICES). */
  voiceAgentModel?: string;

  // Metadata
  lastUpdated: Date;
}

const DEFAULT_USER_SETTINGS: UserSettings = {
  aiProvider: 'anthropic',
  aiModel: 'claude-sonnet-5',
  aiDraftingPreferences: {
    userName: '',
    tones: ['professional', 'friendly'],
    length: undefined,
    useExclamations: undefined,
    signOffStyle: 'best',
    customSignOff: '',
    customInstructions: '',
  },
  voiceSettings: DEFAULT_VOICE_SETTINGS,
  settingsVersion: SETTINGS_VERSION,
  agentV2: false,
  lastUpdated: new Date(),
};

function settingsDocRef(userId: string) {
  return doc(db, 'users', userId, 'settings', 'preferences');
}

/**
 * Normalises a raw Firestore document into UserSettings. Legacy docs (no
 * `voiceSettings`) get their `ttsSettings` + `voiceModeSettings` folded into
 * the unified shape in memory; `migrateStoredSettings` persists that once.
 */
function fromFirestore(data: DocumentData): UserSettings {
  const hasUnified = data.voiceSettings && typeof data.voiceSettings === 'object';
  const voiceSettings = hasUnified
    ? coerceVoiceSettings(data.voiceSettings)
    : migrateLegacyVoiceSettings(data.ttsSettings, data.voiceModeSettings);

  // Strip legacy keys so they never round-trip through saveUserSettings.
  const rest: DocumentData = { ...data };
  delete rest.ttsSettings;
  delete rest.voiceModeSettings;

  return {
    ...DEFAULT_USER_SETTINGS,
    ...rest,
    voiceSettings,
    settingsVersion: hasUnified ? (typeof data.settingsVersion === 'number' ? data.settingsVersion : SETTINGS_VERSION) : 1,
    lastUpdated: data.lastUpdated?.toDate?.() || new Date(),
  };
}

/**
 * One-time migration of a stored settings doc to SETTINGS_VERSION.
 * v1 → v2: write `voiceSettings` derived from the legacy blobs and delete them.
 * v2 → v3: `coerceVoiceSettings` adds the voice v3 fields with their defaults.
 * Idempotent; safe to call on every load.
 */
export async function migrateStoredSettings(userId: string): Promise<void> {
  try {
    const docRef = settingsDocRef(userId);
    const docSnap = await getDoc(docRef);
    if (!docSnap.exists()) return;
    const data = docSnap.data();
    const hasUnified = data.voiceSettings && typeof data.voiceSettings === 'object';
    if (hasUnified && data.settingsVersion === SETTINGS_VERSION) return;

    const voiceSettings = hasUnified
      ? coerceVoiceSettings(data.voiceSettings)
      : migrateLegacyVoiceSettings(data.ttsSettings, data.voiceModeSettings);

    await setDoc(
      docRef,
      {
        voiceSettings,
        settingsVersion: SETTINGS_VERSION,
        ttsSettings: deleteField(),
        voiceModeSettings: deleteField(),
      },
      { merge: true }
    );
    console.log('[Settings] Migrated voice settings to v' + SETTINGS_VERSION, voiceSettings);
  } catch (error) {
    console.error('Error migrating stored settings:', error);
  }
}

/**
 * Get user settings from Firestore
 */
export async function getUserSettings(userId: string): Promise<UserSettings> {
  try {
    const docSnap = await getDoc(settingsDocRef(userId));
    if (docSnap.exists()) return fromFirestore(docSnap.data());
    // If no settings exist, return defaults
    return DEFAULT_USER_SETTINGS;
  } catch (error) {
    console.error('Error fetching user settings:', error);
    return DEFAULT_USER_SETTINGS;
  }
}

/**
 * Save user settings to Firestore
 */
export async function saveUserSettings(userId: string, settings: Partial<UserSettings>): Promise<void> {
  try {
    const docRef = settingsDocRef(userId);

    // Get current settings to merge with updates
    const current = await getUserSettings(userId);

    // Deep merge for nested objects like aiDraftingPreferences
    // Filter out undefined values as Firestore doesn't support them
    const cleanedDraftingPrefs = settings.aiDraftingPreferences ?
      Object.entries(settings.aiDraftingPreferences).reduce((acc, [key, value]) => {
        // Only include non-undefined values
        if (value !== undefined) {
          acc[key as keyof AIDraftingPreferences] = value;
        }
        return acc;
      }, {} as Partial<AIDraftingPreferences>) : {};

    // Create updated settings, handling undefined values properly
    const aiDraftingPreferences: AIDraftingPreferences = {
      ...current.aiDraftingPreferences,
      ...cleanedDraftingPrefs,
    };

    // Firestore rejects undefined: drop unset optional keys entirely
    const prefsRecord: Partial<AIDraftingPreferences> = aiDraftingPreferences;
    if (prefsRecord.length === undefined) {
      delete prefsRecord.length;
    }
    if (prefsRecord.useExclamations === undefined) {
      delete prefsRecord.useExclamations;
    }

    const updated: UserSettings = {
      ...current,
      ...settings,
      aiDraftingPreferences,
      voiceSettings: coerceVoiceSettings({
        ...current.voiceSettings,
        ...(settings.voiceSettings || {}),
      }),
      settingsVersion: SETTINGS_VERSION,
      lastUpdated: new Date(),
    };

    await setDoc(docRef, updated);
  } catch (error) {
    console.error('Error saving user settings:', error);
    throw error;
  }
}

/**
 * Subscribe to user settings changes in Firestore
 * Returns an unsubscribe function
 */
export function subscribeToUserSettings(
  userId: string,
  onSettingsChange: (settings: UserSettings) => void
): Unsubscribe {
  return onSnapshot(settingsDocRef(userId), (docSnap) => {
    if (docSnap.exists()) {
      onSettingsChange(fromFirestore(docSnap.data()));
    } else {
      // If no settings exist, use defaults
      onSettingsChange(DEFAULT_USER_SETTINGS);
    }
  }, (error) => {
    console.error('Error subscribing to user settings:', error);
  });
}

/**
 * Migrate settings from localStorage to Firestore (one-time migration)
 */
export async function migrateSettingsFromLocalStorage(userId: string): Promise<void> {
  try {
    // Check if we've already migrated
    const docSnap = await getDoc(settingsDocRef(userId));

    if (docSnap.exists()) {
      // Settings already exist in Firestore, no need to migrate
      return;
    }

    // Get settings from localStorage
    const settings: Partial<UserSettings> = {};

    // Get drafting preferences
    const draftingPrefsStr = localStorage.getItem('flomail-drafting-preferences');
    if (draftingPrefsStr) {
      try {
        const parsed = JSON.parse(draftingPrefsStr);
        // Remove deprecated fields
        delete parsed.userRole;
        delete parsed.userOrganization;
        settings.aiDraftingPreferences = parsed;
      } catch {}
    }

    // Get legacy TTS settings (OpenAI voice names map to the default ElevenLabs voice)
    const ttsSettingsStr = localStorage.getItem(LEGACY_TTS_STORAGE_KEY);
    if (ttsSettingsStr) {
      try {
        settings.voiceSettings = migrateLegacyVoiceSettings(JSON.parse(ttsSettingsStr), null);
      } catch {}
    }

    // Save to Firestore if we have any settings to migrate
    if (Object.keys(settings).length > 0) {
      await saveUserSettings(userId, settings);
      console.log('Successfully migrated settings from localStorage to Firestore');
    }
  } catch (error) {
    console.error('Error migrating settings from localStorage:', error);
  }
}
