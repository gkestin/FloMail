'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
// URL state sync uses native browser history API
import { motion, AnimatePresence } from 'framer-motion';
import { useAuth } from '@/contexts/AuthContext';
import { LoginScreen } from './LoginScreen';
import { ReconnectBanner } from './ReconnectBanner';
import { InboxList, MailFolder } from './InboxList';
import { ChatInterface } from './ChatInterface';
import { EmailThread, EmailDraft, AIProvider, AIDraftingPreferences, DraftTone, DraftLength, SignOffStyle } from '@/types';
import { Loader2, LogOut, User, ArrowLeft, ChevronLeft, ChevronRight, Archive, Search, X, Clock, ChevronDown, Pencil, Edit3, Volume2, AudioLines, Bot, Sparkles, Activity } from 'lucide-react';
import { OPENAI_MODELS } from '@/lib/openai';
import { CLAUDE_MODELS } from '@/lib/anthropic';
import { sendEmail, archiveThread, getAttachment, createGmailDraft, updateGmailDraft, hasSnoozedLabel, fetchThread, fetchInbox, markAsRead } from '@/lib/gmail';
import { emailCache } from '@/lib/email-cache';
import { DraftAttachment } from '@/types';
import { SnoozePicker } from './SnoozePicker';
import { FloatingTTSMiniPlayer } from './TTSController';
import { VoiceMode } from './VoiceMode';
import { AgentDiagnostics } from './AgentDiagnostics';
import { SnoozeOption } from '@/lib/snooze-persistence';
import { getUserSettings, saveUserSettings, subscribeToUserSettings, migrateSettingsFromLocalStorage, migrateStoredSettings, VoiceSettings } from '@/lib/user-settings-persistence';
import { DEFAULT_VOICE_SETTINGS, writeVoiceSettings } from '@/lib/voice-settings';
import { DEEPGRAM_VOICES, ELEVENLABS_VOICES, SPEED_MIN, SPEED_MAX, voiceLabelFor } from '@/lib/voices';
import { primeVoiceAudio } from '@/lib/voice/audio-context';
import { authedFetch } from '@/lib/api-client';
import { useThreadPreloader } from '@/hooks/useThreadPreloader';
import { VOICE_DEFAULT_MODEL_ID, VOICE_MODEL_CHOICES } from '@/lib/agent/models';
// ── v2 intelligence (Brief card, new-mail toast, style profile) ──────────────
import { InboxBriefSlot } from './InboxBriefSlot';
import { NewMailToast } from './NewMailToast';
import { StyleProfileSettings } from './StyleProfileSettings';
import { setPendingPrompt } from '@/lib/pending-prompt';
import type { WaitingOnItem } from '@/lib/agent/types';
// ────────────────────────────────────────────────────────────────────────────

import { User as UserType } from '@/types';

// Valid folder names for URL
const VALID_FOLDERS: MailFolder[] = ['inbox', 'sent', 'drafts', 'snoozed', 'starred', 'all'];

type View = 'inbox' | 'chat';

// User avatar component with fallback
function UserAvatar({ user }: { user: UserType }) {
  const [imgError, setImgError] = useState(false);
  
  if (user.photoURL && !imgError) {
    return (
      <img
        src={user.photoURL}
        alt={user.displayName || 'User'}
        className="w-8 h-8 rounded-full object-cover"
        style={{ boxShadow: '0 0 0 2px var(--border-default)' }}
        referrerPolicy="no-referrer"
        onError={() => setImgError(true)}
      />
    );
  }
  
  return (
    <div className="w-8 h-8 rounded-full bg-gradient-to-br from-purple-500 to-cyan-500 flex items-center justify-center">
      <User className="w-4 h-4 text-white" />
    </div>
  );
}

// Settings → Voice: a labelled select in the dropdown's style
function VoiceSelect({ label, value, onChange, options, hint }: { label: string; value: string; onChange: (value: string) => void; options: ReadonlyArray<{ value: string; label: string }>; hint?: string }) {
  return (
    <div className="space-y-2">
      <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>{label}</label>
      <div className="relative">
        <select
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
          className="w-full px-2 py-1.5 pr-6 rounded-lg text-xs appearance-none cursor-pointer focus:outline-none"
          style={{ background: 'var(--bg-interactive)', border: '1px solid var(--border-subtle)', color: 'var(--text-primary)' }}
        >
          {options.map(o => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
      </div>
      {hint && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{hint}</p>}
    </div>
  );
}

// Settings → Voice: a labelled switch
function VoiceToggle({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} className="w-full flex items-start justify-between gap-3 text-left">
      <span className="flex flex-col min-w-0">
        <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>{label}</span>
        <span className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>{hint}</span>
      </span>
      <span className="relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors mt-0.5" style={{ background: checked ? 'rgb(34, 197, 94)' : 'var(--bg-interactive)' }}>
        <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${checked ? 'translate-x-4' : 'translate-x-0.5'}`} />
      </span>
    </button>
  );
}

// Folder display names
const FOLDER_LABELS: Record<MailFolder, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  drafts: 'Drafts',
  snoozed: 'Snoozed',
  starred: 'Starred',
  spam: 'Spam',
  all: 'All Mail',
};

export function FloMailApp() {
  const { user, loading, signOut, getAccessToken, gmailAuthStatus } = useAuth();
  
  const [currentView, setCurrentView] = useState<View>(() => {
    if (typeof window === 'undefined') return 'inbox';
    const params = new URLSearchParams(window.location.search);
    return params.get('thread') ? 'chat' : 'inbox';
  });
  const [selectedThread, setSelectedThread] = useState<EmailThread | null>(null);
  // Always-current ref to the selected thread, so async refreshes can tell
  // whether the user is still viewing the thread they acted on.
  const selectedThreadRef = useRef<EmailThread | null>(null);
  selectedThreadRef.current = selectedThread;
  const [currentDraft, setCurrentDraft] = useState<EmailDraft | null>(null);
  const [isVoiceMode, setIsVoiceMode] = useState(false);
  const [isComposeMode, setIsComposeMode] = useState(false);
  const [isTransitioning, setIsTransitioning] = useState(false);
  // Track navigation direction with state
  const [navigationDirection, setNavigationDirection] = useState<'forward' | 'backward'>('forward');
  const [showProfile, setShowProfile] = useState(false);
  const [allThreads, setAllThreads] = useState<EmailThread[]>([]);
  const [folderThreads, setFolderThreads] = useState<EmailThread[]>([]); // Threads in current folder for navigation
  const [inboxUnreadCount, setInboxUnreadCount] = useState(0); // Unread count for tab title
  // Keep ref in sync with state for use in callbacks
  useEffect(() => { folderThreadsRef.current = folderThreads; }, [folderThreads]);
  const [currentMailFolder, setCurrentMailFolder] = useState<MailFolder>('inbox');
  const [searchQuery, setSearchQuery] = useState(''); // Search query for inbox
  const [snoozePickerOpen, setSnoozePickerOpen] = useState(false);
  // snoozeLoading removed - snooze is now optimistic
  const [errorToast, setErrorToast] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0); // Increment to trigger InboxList refresh
  const [urlInitialized, setUrlInitialized] = useState(false);

  // Preload adjacent threads for seamless navigation
  const navThreads = folderThreads.length > 0 ? folderThreads : allThreads;
  const { getCachedThread, preloadThread } = useThreadPreloader(
    selectedThread,
    navThreads,
    getAccessToken
  );

  // AI Provider settings (moved here from ChatInterface so they persist globally)
  const [aiProvider, setAiProvider] = useState<AIProvider>('anthropic');
  const [aiModel, setAiModel] = useState<string>('claude-sonnet-5');
  const [settingsLoaded, setSettingsLoaded] = useState(false); // Move this up before it's used
  const availableModels = aiProvider === 'openai' ? OPENAI_MODELS : CLAUDE_MODELS;

  // Update model when provider changes (only if settings haven't been loaded from Firestore yet)
  useEffect(() => {
    if (!settingsLoaded) {
      const defaultModel = aiProvider === 'openai' ? 'gpt-5.6-sol' : 'claude-sonnet-5';
      setAiModel(defaultModel);
    }
  }, [aiProvider, settingsLoaded]);
  
  // AI Drafting Preferences
  const defaultPreferences: AIDraftingPreferences = {
    userName: user?.displayName || '',
    tones: [],  // No tones selected by default
    length: undefined,  // No length selected by default
    useExclamations: undefined,  // No preference by default
    signOffStyle: 'none',
    customSignOff: '',
    customInstructions: '',
  };
  
  // Tooltip descriptions for each option
  const toneTooltips: Record<DraftTone, string> = {
    professional: 'Prompt: "Use a professional, business-appropriate tone. Be clear and direct."',
    friendly: 'Prompt: "Use a warm, friendly tone while remaining appropriate. Be personable."',
    casual: 'Prompt: "Use a casual, relaxed tone. Keep it conversational and approachable."',
    formal: 'Prompt: "Use a formal, respectful tone. Be courteous and precise."',
  };
  
  const lengthTooltips: Record<DraftLength, string> = {
    brief: 'Prompt: "Keep messages concise and to the point. Aim for 2-3 sentences when possible."',
    moderate: 'Prompt: "Write messages of moderate length. Include necessary context but avoid being verbose."',
    detailed: 'Prompt: "Write thorough, detailed messages. Include full context and explanation when helpful."',
  };
  
  const [aiDraftingPreferences, setAiDraftingPreferences] = useState<AIDraftingPreferences>(defaultPreferences);
  const [showAIModelSettings, setShowAIModelSettings] = useState(false);
  const [showDraftingSettings, setShowDraftingSettings] = useState(false);

  // Voice Settings — ONE setting shared by read-aloud (TTS) and voice mode
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings>(DEFAULT_VOICE_SETTINGS);

  // v2 brain for TEXT chat — beta, persisted in user settings. Voice mode always runs on the brain (voice v3).
  const [agentV2, setAgentV2] = useState(false);
  const [voiceAgentModel, setVoiceAgentModel] = useState<string>(VOICE_DEFAULT_MODEL_ID);
  const [showAgentActivity, setShowAgentActivity] = useState(false);

  // Settings have been moved up to avoid "used before declaration" error

  // Load and subscribe to user settings from Firestore
  useEffect(() => {
    if (!user?.uid) return;

    let unsubscribe: (() => void) | undefined;

    // First, migrate any existing localStorage settings to Firestore, then
    // upgrade the stored doc shape (v1 ttsSettings/voiceModeSettings → voiceSettings)
    migrateSettingsFromLocalStorage(user.uid)
      .then(() => migrateStoredSettings(user.uid))
      .then(() => {
      // Then load settings from Firestore
      getUserSettings(user.uid).then(settings => {
        setAiProvider(settings.aiProvider);
        setAiModel(settings.aiModel);
        setAiDraftingPreferences({ ...defaultPreferences, ...settings.aiDraftingPreferences });
        setVoiceSettings(settings.voiceSettings);
        // Sync to localStorage so TTSController reads the correct speed/voice on first play
        writeVoiceSettings(settings.voiceSettings);
        setAgentV2(!!settings.agentV2);
        setVoiceAgentModel(settings.voiceAgentModel || VOICE_DEFAULT_MODEL_ID);
        setSettingsLoaded(true);

        // Subscribe to real-time updates
        unsubscribe = subscribeToUserSettings(user.uid, (updatedSettings) => {
          setAiProvider(updatedSettings.aiProvider);
          setAiModel(updatedSettings.aiModel);
          setAiDraftingPreferences({ ...defaultPreferences, ...updatedSettings.aiDraftingPreferences });
          setVoiceSettings(updatedSettings.voiceSettings);
          // Keep localStorage in sync for TTSController
          writeVoiceSettings(updatedSettings.voiceSettings);
          setAgentV2(!!updatedSettings.agentV2);
          setVoiceAgentModel(updatedSettings.voiceAgentModel || VOICE_DEFAULT_MODEL_ID);
        });
      });
    });

    return () => {
      if (unsubscribe) unsubscribe();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid]);

  // Initialize user name from display name if not set
  useEffect(() => {
    if (settingsLoaded && user?.displayName && !aiDraftingPreferences.userName && user.uid) {
      const updates = { userName: user.displayName };
      setAiDraftingPreferences(prev => ({ ...prev, ...updates }));
      saveUserSettings(user.uid, { aiDraftingPreferences: { ...aiDraftingPreferences, ...updates } });
    }
  }, [settingsLoaded, user?.displayName, user?.uid, aiDraftingPreferences]);

  // Save voice settings (read-aloud + voice mode) to Firestore
  const updateVoiceSettings = useCallback((updates: Partial<VoiceSettings>) => {
    if (!user?.uid) return;

    setVoiceSettings(prev => {
      const updated: VoiceSettings = { ...prev, ...updates };
      if (updates.voiceId) updated.voiceLabel = voiceLabelFor(updates.voiceId);
      // Save to Firestore
      saveUserSettings(user.uid, { voiceSettings: updated }).catch(error => {
        console.error('Failed to save voice settings:', error);
      });
      // Mirror to localStorage so TTSController reads it synchronously
      writeVoiceSettings(updated);
      return updated;
    });
  }, [user?.uid]);

  // Save AI drafting preferences to Firestore
  const updateDraftingPreferences = useCallback((updates: Partial<AIDraftingPreferences>) => {
    if (!user?.uid) return;

    setAiDraftingPreferences(prev => {
      const updated = { ...prev, ...updates };
      // Save to Firestore
      saveUserSettings(user.uid, { aiDraftingPreferences: updated }).catch(error => {
        console.error('Failed to save drafting preferences:', error);
      });
      // Also update localStorage for backward compatibility
      localStorage.setItem('flomail-drafting-preferences', JSON.stringify(updated));
      return updated;
    });
  }, [user?.uid]);

  const updateVoiceAgentModel = useCallback((modelId: string) => {
    setVoiceAgentModel(modelId);
    if (!user?.uid) return;
    saveUserSettings(user.uid, { voiceAgentModel: modelId }).catch(error => {
      console.error('Failed to save voice agent model:', error);
    });
  }, [user?.uid]);

  // Persist the v2 toggle
  const updateAgentV2 = useCallback((enabled: boolean) => {
    setAgentV2(enabled);
    if (!user?.uid) return;
    saveUserSettings(user.uid, { agentV2: enabled }).catch(error => {
      console.error('Failed to save agent v2 setting:', error);
    });
  }, [user?.uid]);

  const currentThreadIndexRef = useRef(0);
  const archiveHandlerRef = useRef<(() => void) | null>(null);
  const isUpdatingFromUrl = useRef(false); // Prevent URL update loops
  const loadMoreRef = useRef<(() => Promise<void>) | null>(null);
  const hasMoreRef = useRef<(() => boolean) | null>(null);
  const folderThreadsRef = useRef<EmailThread[]>([]); // Ref for latest folderThreads

  // NOTE: Threads are loaded by InboxList, not here, to avoid duplicate API calls
  // allThreads is updated via handleSelectThread callback from InboxList
  // Use refreshKey to trigger InboxList to reload when needed
  const triggerRefresh = useCallback(() => {
    setRefreshKey(k => k + 1);
  }, []);

  // Handler for InboxList to register its loadMore function
  const handleRegisterLoadMore = useCallback((loadMore: () => Promise<void>, hasMore: () => boolean) => {
    loadMoreRef.current = loadMore;
    hasMoreRef.current = hasMore;
  }, []);

  // Handler for InboxList to notify when threads are updated (e.g., after loadMore)
  const handleThreadsUpdate = useCallback((threads: EmailThread[], folder: MailFolder) => {
    if (folder === currentMailFolder) {
      setFolderThreads(threads);
      // Also update allThreads with any new threads
      setAllThreads(prev => {
        const existingIds = new Set(prev.map(t => t.id));
        const newThreads = threads.filter(t => !existingIds.has(t.id));
        return [...prev, ...newThreads];
      });
    }
    // Track inbox unread count for tab title (only important + unread)
    if (folder === 'inbox') {
      const unread = threads.filter(t => !t.isRead && t.labels?.includes('IMPORTANT')).length;
      setInboxUnreadCount(unread);
    }
  }, [currentMailFolder]);

  // Update browser tab title with unread count
  useEffect(() => {
    if (inboxUnreadCount > 0) {
      document.title = `(${inboxUnreadCount}) FloMail`;
    } else {
      document.title = 'FloMail';
    }
  }, [inboxUnreadCount]);

  // === URL STATE SYNC ===
  // Parse URL params helper
  const parseUrlParams = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    const folder = params.get('folder');
    const thread = params.get('thread');
    const search = params.get('q');
    return {
      folder: (folder && VALID_FOLDERS.includes(folder as MailFolder)) ? folder as MailFolder : 'inbox',
      thread: thread || null,
      search: search || '',
    };
  }, []);

  // Update URL (push to history for navigation, replace for state sync)
  const updateUrl = useCallback((folder: MailFolder, threadId?: string, search?: string, push = false) => {
    const params = new URLSearchParams();
    if (folder !== 'inbox') {
      params.set('folder', folder);
    }
    if (threadId) {
      params.set('thread', threadId);
    }
    if (search) {
      params.set('q', search);
    }
    
    const newUrl = params.toString() ? `?${params.toString()}` : window.location.pathname;
    const currentUrl = window.location.search || '/';
    
    // Only update if URL actually changed
    if (newUrl !== currentUrl && `?${params.toString()}` !== currentUrl) {
      if (push) {
        window.history.pushState({}, '', newUrl);
      } else {
        window.history.replaceState({}, '', newUrl);
      }
    }
  }, []);

  // Read initial state from URL on mount
  useEffect(() => {
    if (urlInitialized || !user) return;
    
    const { folder, thread, search } = parseUrlParams();
    
    console.log('[URL] Initial load:', { folder, thread, search });
    
    // Set folder and search from URL
    setCurrentMailFolder(folder);
    if (search) setSearchQuery(search);
    
    // If there's a thread ID in URL, load folder threads AND the specific thread
    if (thread) {
      const loadThreadFromUrl = async () => {
        try {
          const token = await getAccessToken();
          if (!token) return;
          
          // Map folder to Gmail labelIds
          const folderLabelMap: Record<MailFolder, string[] | undefined> = {
            inbox: ['INBOX'],
            sent: ['SENT'],
            drafts: ['DRAFT'],
            snoozed: undefined, // Special handling
            starred: ['STARRED'],
            spam: ['SPAM'],
            all: undefined, // No filter = all mail
          };
          
          // Load folder threads first so we have the count and position
          const labelIds = folderLabelMap[folder];
          const folderResult = await fetchInbox(token, { labelIds });
          if (folderResult?.threads) {
            setFolderThreads(folderResult.threads);
            setAllThreads(prev => {
              const existingIds = new Set(prev.map(t => t.id));
              const newThreads = folderResult.threads.filter((t: EmailThread) => !existingIds.has(t.id));
              return [...prev, ...newThreads];
            });
            
            // Find the thread index in the folder
            const idx = folderResult.threads.findIndex((t: EmailThread) => t.id === thread);
            if (idx !== -1) {
              currentThreadIndexRef.current = idx;
            }
          }
          
          // Now fetch the full thread data
          const threadData = await fetchThread(token, thread);
          if (threadData) {
            setSelectedThread(threadData);
            setCurrentView('chat');
          }
        } catch (e) {
          console.error('Failed to load thread from URL:', e);
        }
      };
      loadThreadFromUrl();
    }
    
    setUrlInitialized(true);
  }, [user, urlInitialized, parseUrlParams, getAccessToken]);

  // Sync state changes to URL (one-way: state → URL)
  useEffect(() => {
    if (!urlInitialized) return;
    
    const threadId = currentView === 'chat' && selectedThread ? selectedThread.id : undefined;
    updateUrl(currentMailFolder, threadId, searchQuery || undefined);
  }, [currentView, selectedThread?.id, currentMailFolder, searchQuery, urlInitialized, updateUrl]);

  // Handle browser back/forward button (popstate event)
  useEffect(() => {
    const handlePopState = async () => {
      const { folder, thread, search } = parseUrlParams();
      
      console.log('[URL] Popstate:', { folder, thread, search });
      
      // Update folder
      setCurrentMailFolder(folder);
      setSearchQuery(search);
      
      // Handle thread navigation
      if (thread) {
        // Need to load the thread
        try {
          const token = await getAccessToken();
          if (token) {
            const threadData = await fetchThread(token, thread);
            if (threadData) {
              setSelectedThread(threadData);
              setCurrentView('chat');
              return;
            }
          }
        } catch (e) {
          console.error('Failed to load thread on popstate:', e);
        }
      }
      
      // No thread in URL, go to inbox view
      setSelectedThread(null);
      setCurrentView('inbox');
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [parseUrlParams, getAccessToken]);

  // Fallback check for expired snoozes: on app load and every 5 minutes.
  // The server wakes snoozes every minute (/api/cron/process → expired-snoozes
  // job), so this only covers the gap when the cron is not deployed or a wake
  // failed; everything it does is idempotent against the server's work.
  useEffect(() => {
    if (!user) return;

    const checkExpiredSnoozes = async () => {
      try {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const token = await getAccessToken();
        if (!token) return;

        // Import client-side functions
        const { getExpiredSnoozes, deleteSnoozedEmail } = await import('@/lib/snooze-persistence');
        const { unsnoozeThread } = await import('@/lib/gmail');
        
        // Get expired snoozes from Firestore (client-side, authenticated)
        const expired = await getExpiredSnoozes(user.uid);
        
        if (expired.length === 0) return;
        
        console.log(`[Snooze] Found ${expired.length} expired snoozes (server fallback)`);
        
        // Unsnooze each one. Records the server already gave up on (5 failed
        // attempts) are left alone here too, so a broken thread does not spam
        // Gmail from every open tab.
        const { markAsUnsnoozed } = await import('@/lib/snooze-persistence');
        let changed = false;
        for (const snoozed of expired) {
          if ((snoozed.attempts ?? 0) >= 5) continue;
          try {
            await unsnoozeThread(token, snoozed.threadId);
            await deleteSnoozedEmail(user.uid, snoozed.threadId);
            // Mark as recently unsnoozed for "Back!" badge
            await markAsUnsnoozed(user.uid, snoozed.threadId);
            changed = true;
            console.log(`[Snooze] Unsnoozed: ${snoozed.subject}`);
          } catch (e) {
            // The server retries every minute; just report.
            console.warn(`[Snooze] Fallback unsnooze failed for ${snoozed.threadId}:`, e);
          }
        }
        
        // Invalidate caches only if we changed something
        if (changed) {
          emailCache.invalidateFolder('inbox');
          emailCache.invalidateFolder('snoozed');
        }
      } catch (err) {
        console.warn('[Snooze] Fallback expired-snooze check failed:', err);
      }
    };

    // Check immediately on load
    checkExpiredSnoozes();

    // Fallback cadence: every 5 minutes (the server handles the minute-level wake)
    const interval = setInterval(checkExpiredSnoozes, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [user, getAccessToken]);

  // Auto-clear error toast after 5 seconds
  useEffect(() => {
    if (errorToast) {
      const timer = setTimeout(() => setErrorToast(null), 5000);
      return () => clearTimeout(timer);
    }
  }, [errorToast]);

  const handleSelectThread = useCallback(async (thread: EmailThread, folder: MailFolder = 'inbox', threadsInFolder: EmailThread[] = []) => {
    // Set navigation direction (always forward from inbox)
    setNavigationDirection('forward');

    // Small delay to ensure direction is set before thread changes
    await new Promise(resolve => setTimeout(resolve, 10));

    // Set thread immediately for fast UI response (shows metadata)
    setSelectedThread(thread);
    setIsComposeMode(false);
    setCurrentMailFolder(folder);

    // Store the folder's threads for navigation
    if (threadsInFolder.length > 0) {
      setFolderThreads(threadsInFolder);
      // Find index in folder threads (not all threads)
      const idx = threadsInFolder.findIndex((t) => t.id === thread.id);
      if (idx !== -1) {
        currentThreadIndexRef.current = idx;
      }
    } else {
      // Fallback: find in allThreads
      const idx = allThreads.findIndex((t) => t.id === thread.id);
      if (idx !== -1) {
        currentThreadIndexRef.current = idx;
      }
    }
    
    setCurrentView('chat'); // Go directly to chat for the "flow" experience
    
    // Push to browser history so back button works
    const params = new URLSearchParams();
    if (folder !== 'inbox') params.set('folder', folder);
    params.set('thread', thread.id);
    const newUrl = `?${params.toString()}`;
    window.history.pushState({}, '', newUrl);
    
    // If thread only has metadata, fetch full content in background
    if (thread._metadataOnly) {
      try {
        const token = await getAccessToken();
        if (token) {
          const fullThread = await fetchThread(token, thread.id);
          // Update the selected thread with full content
          setSelectedThread(fullThread);
          // Also update in the thread lists
          setAllThreads(prev => prev.map((t: EmailThread) => 
            t.id === fullThread.id ? fullThread : t
          ));
          setFolderThreads(prev => prev.map((t: EmailThread) => 
            t.id === fullThread.id ? fullThread : t
          ));
        }
      } catch (e) {
        console.error('Failed to fetch full thread content:', e);
      }
    }
  }, [allThreads, getAccessToken]);

  // ── v2 intelligence: Brief card / triage / nudge / new-mail handlers ──────
  // Resolve a thread id (from the brief, a toast or a waiting-on row) to an
  // EmailThread — from the lists we already hold when possible, else Gmail.
  const resolveThreadById = useCallback(async (threadId: string): Promise<EmailThread | null> => {
    const known = folderThreadsRef.current.find(t => t.id === threadId) || allThreads.find(t => t.id === threadId);
    if (known) return known;
    const cached = getCachedThread(threadId);
    if (cached) return cached;
    try {
      const token = await getAccessToken();
      if (!token) return null;
      return await fetchThread(token, threadId);
    } catch (e) {
      console.error('[intel] failed to load thread', threadId, e);
      setErrorToast('Could not open that email — it may have moved.');
      return null;
    }
  }, [allThreads, getCachedThread, getAccessToken]);

  const handleOpenThreadById = useCallback(async (threadId: string) => {
    const thread = await resolveThreadById(threadId);
    if (!thread) return;
    const list = folderThreadsRef.current.some(t => t.id === threadId) ? folderThreadsRef.current : [thread, ...folderThreadsRef.current];
    await handleSelectThread(thread, 'inbox', list);
  }, [resolveThreadById, handleSelectThread]);

  // Start triage: walk the brief's priority queue instead of folder order.
  const handleStartTriage = useCallback(async (threadIds: string[]) => {
    if (threadIds.length === 0) return;
    const byId = new Map(folderThreadsRef.current.map(t => [t.id, t] as const));
    allThreads.forEach(t => { if (!byId.has(t.id)) byId.set(t.id, t); });
    const ordered: EmailThread[] = [];
    for (const id of threadIds) {
      const t = byId.get(id) ?? (ordered.length === 0 ? await resolveThreadById(id) : null);
      if (t) ordered.push(t);
    }
    if (ordered.length === 0) return;
    await handleSelectThread(ordered[0], 'inbox', ordered);
  }, [allThreads, resolveThreadById, handleSelectThread]);

  // Nudge: open the thread and hand the chat a one-shot "draft a follow-up" prompt.
  const handleNudge = useCallback(async (item: WaitingOnItem) => {
    setPendingPrompt(item.threadId, `Draft a short, friendly follow-up to ${item.to} on this thread — it's been ${item.daysWaiting} day${item.daysWaiting === 1 ? '' : 's'} with no reply. Keep it to two or three sentences.`);
    await handleOpenThreadById(item.threadId);
  }, [handleOpenThreadById]);
  // ──────────────────────────────────────────────────────────────────────────

  // ── v2 intelligence: Gmail push watch registration (new-mail toast / brief refresh) ──
  // Best-effort, once per signed-in session and at most once per 24 h. The server
  // answers with an error when Pub/Sub is not configured; that must never reach the user.
  useEffect(() => {
    if (!user?.uid || typeof window === 'undefined') return;
    const KEY = 'flomail_watch_registered_at';
    const DAY_MS = 24 * 60 * 60 * 1000;
    try {
      const last = Number(window.localStorage.getItem(KEY) || 0);
      if (last && Date.now() - last < DAY_MS) return;
    } catch { /* storage unavailable: just try */ }
    let cancelled = false;
    authedFetch('/api/gmail/watch', { method: 'POST' })
      .then((res) => {
        if (cancelled || !res.ok) return;
        try { window.localStorage.setItem(KEY, String(Date.now())); } catch { /* ignore */ }
      })
      .catch(() => { /* not signed in yet / Pub/Sub not configured: silent */ });
    return () => { cancelled = true; };
  }, [user?.uid]);
  // ──────────────────────────────────────────────────────────────────────────

  const handleBack = useCallback(() => {
    // Use browser history if available
    window.history.back();
  }, []);

  // Go back to the current folder's list (preserves folder selection)
  const handleBackToList = useCallback(() => {
    setSelectedThread(null);
    setCurrentDraft(null);
    setIsVoiceMode(false);
    setCurrentView('inbox');
    // DON'T reset currentMailFolder - preserve where user came from
    // Clear search only if going back to a different folder
    triggerRefresh(); // Signal InboxList to refresh
    // Update URL without folder reset
    window.history.pushState({}, '', currentMailFolder === 'inbox' ? '/' : `/?folder=${currentMailFolder}`);
  }, [triggerRefresh, currentMailFolder]);
  
  const handleGoToInbox = useCallback(() => {
    setSelectedThread(null);
    setCurrentDraft(null);
    setIsVoiceMode(false);
    setIsComposeMode(false);
    setCurrentView('inbox');
    setCurrentMailFolder('inbox'); // Reset to inbox folder
    setSearchQuery(''); // Clear any search
    triggerRefresh(); // Signal InboxList to refresh
    // Update URL to root
    window.history.pushState({}, '', '/');
  }, [triggerRefresh, selectedThread]);

  // Voice mode: the brain said "back to the inbox". Only the open thread goes away — the voice
  // session (mic, sockets, conversation) stays up and VoiceMode shows "Inbox".
  const handleVoiceGoToInbox = useCallback(() => {
    setSelectedThread(null);
    setCurrentDraft(null);
    setIsComposeMode(false);
    setCurrentMailFolder('inbox');
    setSearchQuery('');
    currentThreadIndexRef.current = -1; // "next" from the inbox opens the first thread
    window.history.pushState({}, '', '/');
  }, []);

  // Voice mode started from the inbox list: no thread open, the brain gets `event:'open'` without one.
  const handleStartVoiceFromInbox = useCallback(() => {
    // Inside the tap: iOS only lets audio start from a user gesture.
    primeVoiceAudio();
    setSelectedThread(null);
    setCurrentDraft(null);
    setIsComposeMode(false);
    currentThreadIndexRef.current = -1;
    setIsVoiceMode(true);
    setCurrentView('chat');
  }, []);

  // Leaving voice mode with no thread open: there is no chat to fall back to — show the list.
  const handleExitVoiceMode = useCallback(() => {
    setIsVoiceMode(false);
    if (!selectedThreadRef.current) {
      setCurrentView('inbox');
      triggerRefresh();
    }
  }, [triggerRefresh]);

  // v2: the brain asked the screen to open a specific thread (open_thread / queue navigation)
  const handleNavigateToThread = useCallback(async (threadId: string) => {
    if (selectedThreadRef.current?.id === threadId) return;
    const navThreads = folderThreadsRef.current.length > 0 ? folderThreadsRef.current : allThreads;
    const known = navThreads.find(t => t.id === threadId);
    if (known) {
      await handleSelectThread(known, currentMailFolder, navThreads);
      return;
    }
    try {
      const token = await getAccessToken();
      if (!token) return;
      const full = await fetchThread(token, threadId);
      setSelectedThread(full);
      setIsComposeMode(false);
      setCurrentView('chat');
    } catch (e) {
      console.error('Failed to open thread from agent:', e);
      setErrorToast('Could not open that email.');
    }
  }, [allThreads, currentMailFolder, getAccessToken, handleSelectThread]);

  // v2: the server already executed an action (archive / snooze / move / batch / undo). This
  // only keeps the lists and caches in sync. It NEVER navigates: the server owns the focus
  // queue and auto-advances through `navigate` events (one owner, no double-stepping).
  const handleAgentAction = useCallback((action: { action: string; threadIds: string[]; label: string }) => {
    const removes = action.action === 'archive' || action.action === 'snooze' || action.action === 'batch' || action.action === 'unsubscribe';
    if (action.action === 'undo') {
      emailCache.invalidateFolder('inbox');
      emailCache.invalidateFolder('snoozed');
      triggerRefresh();
      return;
    }
    emailCache.invalidateFolder('inbox');
    emailCache.invalidateFolder('all');
    if (action.action === 'snooze' || action.action === 'unsnooze') emailCache.invalidateFolder('snoozed');
    if (!removes || action.threadIds.length === 0) {
      if (action.action === 'move_to_inbox' || action.action === 'unsnooze') triggerRefresh();
      return;
    }
    const ids = new Set(action.threadIds);
    const navThreads = folderThreadsRef.current.length > 0 ? folderThreadsRef.current : allThreads;
    const current = selectedThreadRef.current;
    const remaining = navThreads.filter(t => !ids.has(t.id));
    // Keep the ref current synchronously so a `navigate` event in the same tick sees the trimmed list.
    folderThreadsRef.current = remaining;
    setAllThreads(prev => prev.filter(t => !ids.has(t.id)));
    setFolderThreads(remaining);
    if (current) {
      const idx = remaining.findIndex(t => t.id === current.id);
      if (idx !== -1) currentThreadIndexRef.current = idx;
    }
  }, [allThreads, triggerRefresh]);

  const handleDraftCreated = useCallback((draft: EmailDraft) => {
    setCurrentDraft(draft);
  }, []);

  const handleSendEmail = useCallback(async (draft: EmailDraft) => {
    const token = await getAccessToken();
    if (!token) throw new Error('Not authenticated');
    
    // Fetch attachment data for any attachments that are from original messages
    let processedDraft = draft;
    if (draft.attachments && draft.attachments.length > 0) {
      const attachmentsWithData = await Promise.all(
        draft.attachments.map(async (att): Promise<DraftAttachment | null> => {
          // If it's from original and doesn't have data, fetch it
          if (att.isFromOriginal && !att.data && att.messageId && att.attachmentId) {
            try {
              const data = await getAttachment(token, att.messageId, att.attachmentId);
              return { ...att, data };
            } catch (err) {
              console.error(`Failed to fetch attachment ${att.filename}:`, err);
              // Skip failed attachments
              return null;
            }
          }
          return att;
        })
      );
      
      // Filter out failed attachments
      processedDraft = {
        ...draft,
        attachments: attachmentsWithData.filter((att): att is DraftAttachment => att !== null),
      };
    }
    
    await sendEmail(token, processedDraft);
    // Note: If draft.gmailDraftId exists, sendEmail uses drafts.send which 
    // automatically deletes the draft - no manual cleanup needed!
    
    setCurrentDraft(null);
    
    // Invalidate sent folder cache (new email there), drafts cache, and current thread
    emailCache.invalidateFolder('sent');
    emailCache.invalidateFolder('drafts');
    
    // Refresh the current thread to show the sent message immediately
    if (selectedThread) {
      emailCache.invalidateThread(selectedThread.id);
      try {
        // Fetch the updated thread with the new sent message
        const updatedThread = await fetchThread(token, selectedThread.id);
        if (updatedThread) {
          // Only replace the visible thread if the user is STILL viewing it --
          // otherwise a slow refresh would clobber a thread they just opened.
          if (selectedThreadRef.current?.id === updatedThread.id) {
            setSelectedThread(updatedThread);
          }
          // Also update the thread in the threads lists
          setAllThreads(prev => prev.map((t: EmailThread) => 
            t.id === updatedThread.id ? updatedThread : t
          ));
          setFolderThreads(prev => prev.map((t: EmailThread) => 
            t.id === updatedThread.id ? updatedThread : t
          ));
        }
      } catch (e) {
        console.error('Failed to refresh thread after send:', e);
      }
    }
  }, [getAccessToken, selectedThread]);

  const handleSaveDraft = useCallback(async (draft: EmailDraft): Promise<EmailDraft> => {
    const token = await getAccessToken();
    if (!token) throw new Error('Not authenticated');
    
    // Fetch attachment data for any attachments that are from original messages
    let processedDraft = draft;
    if (draft.attachments && draft.attachments.length > 0) {
      const attachmentsWithData = await Promise.all(
        draft.attachments.map(async (att): Promise<DraftAttachment | null> => {
          if (att.isFromOriginal && !att.data && att.messageId && att.attachmentId) {
            try {
              const data = await getAttachment(token, att.messageId, att.attachmentId);
              return { ...att, data };
            } catch (err) {
              console.error(`Failed to fetch attachment ${att.filename}:`, err);
              return null;
            }
          }
          return att;
        })
      );
      
      processedDraft = {
        ...draft,
        attachments: attachmentsWithData.filter((att): att is DraftAttachment => att !== null),
      };
    }
    
    // Update existing draft if we have a gmailDraftId, otherwise create new
    let savedDraftId: string;
    if (draft.gmailDraftId) {
      savedDraftId = await updateGmailDraft(token, draft.gmailDraftId, processedDraft);
    } else {
      savedDraftId = await createGmailDraft(token, processedDraft);
    }
    
    // Create the saved draft with the ID
    const savedDraft = { ...processedDraft, gmailDraftId: savedDraftId };

    console.log('[FloMailApp] Saved draft with gmailDraftId:', savedDraftId);
    console.log('[FloMailApp] savedDraft object:', savedDraft);

    // Update the draft with the saved ID so future saves update instead of create
    setCurrentDraft(prev => prev ? savedDraft : null);
    
    // Invalidate drafts folder cache
    emailCache.invalidateFolder('drafts');
    
    // Return the saved draft with ID for ChatInterface to update its state
    return savedDraft;
  }, [getAccessToken]);

  const handleDeleteDraft = useCallback(async (draftId: string) => {
    const token = await getAccessToken();
    if (!token) throw new Error('Not authenticated');
    
    const { deleteGmailDraft } = await import('@/lib/gmail');
    await deleteGmailDraft(token, draftId);
    
    // Invalidate drafts folder cache
    emailCache.invalidateFolder('drafts');
    
    // Refresh current thread to remove draft indicator
    if (selectedThread) {
      emailCache.invalidateThread(selectedThread.id);
      try {
        const updatedThread = await fetchThread(token, selectedThread.id);
        if (updatedThread) {
          setSelectedThread(updatedThread);
          setAllThreads(prev => prev.map((t: EmailThread) => 
            t.id === updatedThread.id ? updatedThread : t
          ));
          setFolderThreads(prev => prev.map((t: EmailThread) => 
            t.id === updatedThread.id ? updatedThread : t
          ));
        }
      } catch (e) {
        console.error('Failed to refresh thread after delete:', e);
      }
    }
  }, [getAccessToken, selectedThread]);

  const handleArchive = useCallback(async () => {
    if (!selectedThread) return;

    const threadToArchive = selectedThread;

    try {
      const token = await getAccessToken();
      if (!token) return;

      // OPTIMISTIC: Update UI immediately before API call
      emailCache.removeThreadFromFolder(currentMailFolder, threadToArchive.id);
      emailCache.invalidateFolder('all');

      const navThreads = folderThreads.length > 0 ? folderThreads : allThreads;
      const currentIndex = navThreads.findIndex(t => t.id === threadToArchive.id);
      const remainingThreads = navThreads.filter((t) => t.id !== threadToArchive.id);

      setAllThreads(prev => prev.filter((t) => t.id !== threadToArchive.id));
      setFolderThreads(remainingThreads);

      if (remainingThreads.length === 0) {
        setSelectedThread(null);
        setCurrentDraft(null);
        setCurrentView('inbox');
      } else {
        const nextThread = remainingThreads[currentIndex] || remainingThreads[currentIndex - 1] || remainingThreads[0];
        setCurrentDraft(null);
        currentThreadIndexRef.current = remainingThreads.findIndex(t => t.id === nextThread.id);
        setCurrentView('chat');

        // Try cached thread for instant transition
        const cachedThread = getCachedThread(nextThread.id);
        if (cachedThread) {
          setSelectedThread(cachedThread);
          if (!cachedThread.isRead) {
            markAsRead(token, cachedThread.id).catch(() => {});
            setAllThreads(prev => prev.map((t: EmailThread) =>
              t.id === cachedThread.id ? { ...t, isRead: true } : t
            ));
            setFolderThreads(prev => prev.map((t: EmailThread) =>
              t.id === cachedThread.id ? { ...t, isRead: true } : t
            ));
            setSelectedThread(prev => prev ? { ...prev, isRead: true } : prev);
          }
        } else {
          setSelectedThread(nextThread);
          fetchThread(token, nextThread.id).then(fullThread => {
            if (fullThread) {
              const wasUnread = !fullThread.isRead;
              setSelectedThread(fullThread);
              if (wasUnread) {
                markAsRead(token, fullThread.id).catch(() => {});
                emailCache.invalidateThread(fullThread.id);
                setAllThreads(prev => prev.map((t: EmailThread) =>
                  t.id === fullThread.id ? { ...t, isRead: true } : t
                ));
                setFolderThreads(prev => prev.map((t: EmailThread) =>
                  t.id === fullThread.id ? { ...t, isRead: true } : t
                ));
                setSelectedThread(prev => prev ? { ...prev, isRead: true } : prev);
              }
            }
          }).catch(e => {
            console.error('Failed to fetch full thread after archive:', e);
          });
        }
      }

      // BACKGROUND: Actually archive. On failure, restore the list so the UI
      // never shows an email as archived when it isn't.
      archiveThread(token, threadToArchive.id).catch(err => {
        console.error('Archive failed:', err);
        setErrorToast('Could not archive that email. It is still in your inbox.');
        triggerRefresh();
      });
    } catch (err) {
      console.error('Failed to archive:', err);
    }
  }, [selectedThread, getAccessToken, currentMailFolder, folderThreads, allThreads, getCachedThread, triggerRefresh]);

  // Handler for top bar archive button - uses registered handler from ChatInterface for notification
  const handleTopBarArchive = useCallback(() => {
    if (archiveHandlerRef.current) {
      archiveHandlerRef.current();
    } else {
      handleArchive();
    }
  }, [handleArchive]);

  // Move to inbox (unarchive)
  const handleMoveToInbox = useCallback(async () => {
    if (!selectedThread) return;
    try {
      const token = await getAccessToken();
      if (!token) return;
      
      const { moveToInbox } = await import('@/lib/gmail');
      await moveToInbox(token, selectedThread.id);
      // Refresh the thread list
      triggerRefresh();
    } catch (err) {
      console.error('Failed to move to inbox:', err);
      setErrorToast('Could not move that email to the inbox. Please try again.');
    }
  }, [selectedThread, getAccessToken, triggerRefresh]);

  // Star email
  const handleStar = useCallback(async () => {
    if (!selectedThread) return;
    try {
      const token = await getAccessToken();
      if (!token) return;
      
      const { starThread } = await import('@/lib/gmail');
      await starThread(token, selectedThread.id);
    } catch (err) {
      console.error('Failed to star:', err);
      setErrorToast('Could not star that email. Please try again.');
    }
  }, [selectedThread, getAccessToken]);

  // Unstar email
  const handleUnstar = useCallback(async () => {
    if (!selectedThread) return;
    try {
      const token = await getAccessToken();
      if (!token) return;
      
      const { unstarThread } = await import('@/lib/gmail');
      await unstarThread(token, selectedThread.id);
    } catch (err) {
      console.error('Failed to unstar:', err);
      setErrorToast('Could not remove the star. Please try again.');
    }
  }, [selectedThread, getAccessToken]);

  const handleNextEmail = useCallback(async () => {
    // Prevent rapid navigation during transitions
    if (isTransitioning) return;

    setIsTransitioning(true);

    // Set direction FIRST
    setNavigationDirection('forward');
    await new Promise(resolve => setTimeout(resolve, 10));

    // Use folder-specific threads for navigation (fall back to allThreads if empty)
    const navThreads = folderThreads.length > 0 ? folderThreads : allThreads;

    if (navThreads.length === 0) {
      setSelectedThread(null);
      setCurrentDraft(null);
      setCurrentView('inbox');
      setIsTransitioning(false);
      return;
    }

    // Simply go to next index in the list
    const currentIndex = currentThreadIndexRef.current;
    const nextIndex = currentIndex + 1;

    // If we're at the last loaded thread and there are more to load
    if (nextIndex >= navThreads.length) {
      const hasMore = hasMoreRef.current?.() ?? false;
      if (hasMore && loadMoreRef.current) {
        // Load more threads, then navigate to the first new one
        await loadMoreRef.current();
        // After loading, folderThreadsRef will have the updated threads via onThreadsUpdate
        // Use a small delay to ensure state has propagated
        setTimeout(() => {
          // Use ref to get the latest threads (state may have updated)
          const updatedThreads = folderThreadsRef.current.length > 0 ? folderThreadsRef.current : allThreads;
          if (nextIndex < updatedThreads.length) {
            const newThread = updatedThreads[nextIndex];
            if (newThread) {
              setCurrentDraft(null);
              currentThreadIndexRef.current = nextIndex;
              setCurrentView('chat');
              getAccessToken().then(async (token) => {
                if (token) {
                  try {
                    const fullThread = await fetchThread(token, newThread.id);
                    if (fullThread) {
                      // Store unread status for auto-expand
                      const wasUnread = !fullThread.isRead;

                      // Set thread FIRST while still unread (so ChatInterface can see it and auto-expand)
                      setSelectedThread(fullThread);

                      // Then mark as read if it was unread
                      if (wasUnread) {
                        await markAsRead(token, fullThread.id);
                        // Invalidate cache for this thread (was missing here!)
                        emailCache.invalidateThread(fullThread.id);
                        // Update all thread lists to show as read
                        setAllThreads(prev => prev.map((t: EmailThread) =>
                          t.id === fullThread.id ? { ...t, isRead: true } : t
                        ));
                        setFolderThreads(prev => prev.map((t: EmailThread) =>
                          t.id === fullThread.id ? { ...t, isRead: true } : t
                        ));
                        // Update selectedThread to reflect read status
                        setSelectedThread(prev => prev ? { ...prev, isRead: true } : prev);
                      }
                    }
                  } catch (e) {
                    console.error('Failed to fetch full thread:', e);
                  }
                }
                setSelectedThread(prev => prev ?? newThread);
                setIsTransitioning(false);
              });
            } else {
              setIsTransitioning(false);
            }
          } else {
            setIsTransitioning(false);
          }
        }, 100);
        return;
      }
      // No more to load, stay at last
      setIsTransitioning(false);
      return;
    }

    const nextThread = navThreads[nextIndex];

    if (nextThread && nextThread.id !== selectedThread?.id) {
      setCurrentDraft(null);
      currentThreadIndexRef.current = nextIndex;
      setCurrentView('chat');

      // Try to get cached thread first for instant transition
      const cachedThread = getCachedThread(nextThread.id);
      if (cachedThread) {
        // Use cached thread immediately for seamless transition
        setSelectedThread(cachedThread);

        // Mark as read if needed (in background)
        if (!cachedThread.isRead) {
          getAccessToken().then(token => {
            if (token) {
              markAsRead(token, cachedThread.id);
              // Update thread lists
              setAllThreads(prev => prev.map((t: EmailThread) =>
                t.id === cachedThread.id ? { ...t, isRead: true } : t
              ));
              setFolderThreads(prev => prev.map((t: EmailThread) =>
                t.id === cachedThread.id ? { ...t, isRead: true } : t
              ));
              setSelectedThread(prev => prev ? { ...prev, isRead: true } : prev);
            }
          });
        }
        // In voice mode, animation won't fire so reset here
        if (isVoiceMode) setIsTransitioning(false);
      } else {
        // No cached version, fetch it (but still set view immediately to show transition)
        setSelectedThread(nextThread); // Use partial data for immediate transition

        // Fetch full thread data
        try {
          const token = await getAccessToken();
          if (token) {
            const fullThread = await fetchThread(token, nextThread.id);
            if (fullThread) {
              const wasUnread = !fullThread.isRead;
              setSelectedThread(fullThread);

              if (wasUnread) {
                await markAsRead(token, fullThread.id);
                // Update thread lists
                setAllThreads(prev => prev.map((t: EmailThread) =>
                  t.id === fullThread.id ? { ...t, isRead: true } : t
                ));
                setFolderThreads(prev => prev.map((t: EmailThread) =>
                  t.id === fullThread.id ? { ...t, isRead: true } : t
                ));
                setSelectedThread(prev => prev ? { ...prev, isRead: true } : prev);
              }
            }
          }
        } catch (e) {
          console.error('Failed to fetch full thread:', e);
        }
        // In voice mode, animation won't fire so reset here
        if (isVoiceMode) setIsTransitioning(false);
      }
    } else {
      // nextThread is same as current or doesn't exist - reset
      setIsTransitioning(false);
    }
  }, [folderThreads, allThreads, selectedThread, getAccessToken, getCachedThread, isTransitioning, isVoiceMode]);

  const handlePreviousEmail = useCallback(async () => {
    // Prevent rapid navigation during transitions
    if (isTransitioning) return;

    setIsTransitioning(true);

    // Set direction FIRST
    setNavigationDirection('backward');
    await new Promise(resolve => setTimeout(resolve, 10));

    // Use folder-specific threads for navigation (fall back to allThreads if empty)
    const navThreads = folderThreads.length > 0 ? folderThreads : allThreads;

    const prevIndex = currentThreadIndexRef.current - 1;

    if (prevIndex < 0 || navThreads.length === 0) {
      // No previous emails in this folder, stay where we are
      setIsTransitioning(false);
      return;
    }

    const prevThread = navThreads[prevIndex];

    if (prevThread) {
      setCurrentDraft(null);
      currentThreadIndexRef.current = prevIndex;
      setCurrentView('chat');

      // Try to get cached thread first for instant transition
      const cachedThread = getCachedThread(prevThread.id);
      if (cachedThread) {
        // Use cached thread immediately for seamless transition
        setSelectedThread(cachedThread);

        // Mark as read if needed (in background)
        if (!cachedThread.isRead) {
          getAccessToken().then(token => {
            if (token) {
              markAsRead(token, cachedThread.id);
              // Update thread lists
              setAllThreads(prev => prev.map((t: EmailThread) =>
                t.id === cachedThread.id ? { ...t, isRead: true } : t
              ));
              setFolderThreads(prev => prev.map((t: EmailThread) =>
                t.id === cachedThread.id ? { ...t, isRead: true } : t
              ));
              setSelectedThread(prev => prev ? { ...prev, isRead: true } : prev);
            }
          });
        }
        // In voice mode, animation won't fire so reset here
        if (isVoiceMode) setIsTransitioning(false);
      } else {
        // No cached version, fetch it (but still set view immediately to show transition)
        setSelectedThread(prevThread); // Use partial data for immediate transition

        // Fetch full thread data
        try {
          const token = await getAccessToken();
          if (token) {
            const fullThread = await fetchThread(token, prevThread.id);
            if (fullThread) {
              const wasUnread = !fullThread.isRead;
              setSelectedThread(fullThread);

              if (wasUnread) {
                await markAsRead(token, fullThread.id);
                // Update thread lists
                setAllThreads(prev => prev.map((t: EmailThread) =>
                  t.id === fullThread.id ? { ...t, isRead: true } : t
                ));
                setFolderThreads(prev => prev.map((t: EmailThread) =>
                  t.id === fullThread.id ? { ...t, isRead: true } : t
                ));
                setSelectedThread(prev => prev ? { ...prev, isRead: true } : prev);
              }
            }
          }
        } catch (e) {
          console.error('Failed to fetch full thread:', e);
        }
        // In voice mode, animation won't fire so reset here
        if (isVoiceMode) setIsTransitioning(false);
      }
    } else {
      setIsTransitioning(false);
    }
  }, [folderThreads, allThreads, getAccessToken, getCachedThread, isTransitioning, isVoiceMode]);

  // Handler for snooze from the draft card page header
  const handleSnooze = useCallback(async (option: SnoozeOption, customDate?: Date) => {
    if (!selectedThread || !user?.uid) return;

    const threadToSnooze = selectedThread;

    // OPTIMISTIC: Close picker and navigate immediately
    setSnoozePickerOpen(false);

    // Save last snooze option for "repeat" feature
    const { saveLastSnooze } = await import('./SnoozePicker');
    saveLastSnooze(option, customDate);

    // Invalidate caches immediately
    emailCache.invalidateFolder('inbox');
    emailCache.invalidateFolder('snoozed');

    // Remove from local lists and navigate
    setAllThreads(prev => prev.filter(t => t.id !== threadToSnooze.id));
    setFolderThreads(prev => prev.filter(t => t.id !== threadToSnooze.id));
    await handleNextEmail();

    // BACKGROUND: persist the snooze record FIRST, then apply the Gmail label.
    // Ordering matters: the auto-unsnooze poller reads the Firestore record, so
    // the record must exist before the email leaves the inbox -- otherwise a
    // failure between the two steps would make the email vanish with no way back.
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Not authenticated');

      const lastMessage = threadToSnooze.messages[threadToSnooze.messages.length - 1];
      const emailInfo = {
        subject: threadToSnooze.subject || '(No subject)',
        snippet: threadToSnooze.snippet || '',
        senderName: lastMessage?.from?.name || lastMessage?.from?.email || 'Unknown',
      };

      const { calculateSnoozeUntil, saveSnoozedEmail, deleteSnoozedEmail } =
        await import('@/lib/snooze-persistence');
      const snoozeUntil = calculateSnoozeUntil(option, customDate);

      // 1) Write the tracking record first.
      await saveSnoozedEmail(user.uid, threadToSnooze.id, snoozeUntil, emailInfo);

      // 2) Then apply the Gmail label (this is what removes it from the inbox).
      const response = await authedFetch('/api/snooze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'snooze',
          threadId: threadToSnooze.id,
          accessToken: token,
          snoozeUntil: snoozeUntil.toISOString(), // computed here, in the user's local time
          snoozeOption: option,
          customDate: customDate?.toISOString(),
        }),
      });

      if (!response.ok) {
        // Roll back the record so we never leave an orphaned snooze.
        await deleteSnoozedEmail(user.uid, threadToSnooze.id).catch(() => {});
        throw new Error('Failed to apply snooze label');
      }
    } catch (err) {
      console.error('Snooze failed:', err);
      // Roll back any snooze record we may have written (covers a thrown fetch,
      // not just a !ok response) so we never leave an orphan for an email that
      // is still in the inbox.
      try {
        const { deleteSnoozedEmail } = await import('@/lib/snooze-persistence');
        await deleteSnoozedEmail(user.uid, threadToSnooze.id);
      } catch {}
      // The email is still in the inbox server-side -- restore the view to match.
      triggerRefresh();
      setErrorToast('Could not snooze that email. It is still in your inbox.');
    }
  }, [selectedThread, user, getAccessToken, handleNextEmail, triggerRefresh]);

  // Handler for snooze from chat AI - takes a Date directly
  const handleSnoozeFromChat = useCallback(async (snoozeUntil: Date) => {
    if (!selectedThread || !user?.uid) return;

    const threadToSnooze = selectedThread;

    // OPTIMISTIC: Invalidate caches and navigate immediately
    emailCache.invalidateFolder('inbox');
    emailCache.invalidateFolder('snoozed');
    setAllThreads(prev => prev.filter(t => t.id !== threadToSnooze.id));
    setFolderThreads(prev => prev.filter(t => t.id !== threadToSnooze.id));
    await handleNextEmail();

    // BACKGROUND: persist the snooze record FIRST, then apply the Gmail label
    // (see handleSnooze for why the ordering matters).
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Not authenticated');

      const lastMessage = threadToSnooze.messages[threadToSnooze.messages.length - 1];
      const emailInfo = {
        subject: threadToSnooze.subject || '(No subject)',
        snippet: threadToSnooze.snippet || '',
        senderName: lastMessage?.from?.name || lastMessage?.from?.email || 'Unknown',
      };

      const { saveSnoozedEmail, deleteSnoozedEmail } = await import('@/lib/snooze-persistence');

      // 1) Write the tracking record first.
      await saveSnoozedEmail(user.uid, threadToSnooze.id, snoozeUntil, emailInfo);

      // 2) Then apply the Gmail label.
      const response = await authedFetch('/api/snooze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'snooze',
          threadId: threadToSnooze.id,
          accessToken: token,
          snoozeUntil: snoozeUntil.toISOString(),
          snoozeOption: 'custom',
          customDate: snoozeUntil.toISOString(),
        }),
      });

      if (!response.ok) {
        await deleteSnoozedEmail(user.uid, threadToSnooze.id).catch(() => {});
        throw new Error('Failed to apply snooze label');
      }
    } catch (err) {
      console.error('Snooze from chat failed:', err);
      // Roll back any snooze record we may have written (covers a thrown fetch).
      try {
        const { deleteSnoozedEmail } = await import('@/lib/snooze-persistence');
        await deleteSnoozedEmail(user.uid, threadToSnooze.id);
      } catch {}
      triggerRefresh();
      setErrorToast('Could not snooze that email. It is still in your inbox.');
    }
  }, [selectedThread, user, getAccessToken, handleNextEmail, triggerRefresh]);

  // Loading state
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-base)' }}>
        <Loader2 className="w-8 h-8 animate-spin text-blue-400" />
      </div>
    );
  }

  // Not logged in
  if (!user) {
    return <LoginScreen />;
  }

  // Main app
  return (
    <div className="min-h-screen flex flex-col" style={{ background: 'var(--bg-base)', color: 'var(--text-primary)' }}>
      {/* Profile dropdown */}
      <AnimatePresence>
        {showProfile && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-40"
              onClick={() => setShowProfile(false)}
            />
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="absolute top-16 right-4 z-50 w-80 max-h-[calc(100vh-100px)] rounded-xl shadow-2xl overflow-y-auto"
              style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-default)' }}
            >
              {/* User profile header */}
              <div className="p-4" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                <div className="flex items-center gap-3">
                  {user.photoURL ? (
                    <img
                      src={user.photoURL}
                      alt={user.displayName || 'User'}
                      className="w-10 h-10 rounded-full"
                    />
                  ) : (
                    <div className="w-10 h-10 rounded-full bg-gradient-to-br from-purple-500 to-cyan-500 flex items-center justify-center">
                      <User className="w-5 h-5 text-white" />
                    </div>
                  )}
                  <div className="flex-1 min-w-0">
                    <p className="font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                      {user.displayName || 'User'}
                    </p>
                    <p className="text-sm truncate" style={{ color: 'var(--text-secondary)' }}>{user.email}</p>
                  </div>
                </div>
              </div>

              {/* Settings sections - all collapsible with uniform style */}
              <div className="py-1">

                {/* ── AI Model ─────────────────────────────────────── */}
                <div style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                  <button
                    type="button"
                    onClick={() => setShowAIModelSettings(!showAIModelSettings)}
                    className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/5 transition-colors"
                  >
                    <div className="flex items-center gap-2.5">
                      <Bot className="w-4 h-4" style={{ color: 'rgb(99, 102, 241)' }} />
                      <span className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>AI Model</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        {aiProvider === 'anthropic' ? 'Claude' : 'GPT'}
                      </span>
                      <ChevronDown
                        className={`w-4 h-4 transition-transform ${showAIModelSettings ? 'rotate-180' : ''}`}
                        style={{ color: 'var(--text-muted)' }}
                      />
                    </div>
                  </button>

                  <AnimatePresence>
                    {showAIModelSettings && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.2 }}
                        className="overflow-hidden"
                      >
                        <div className="px-4 pb-3 space-y-3">
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setAiProvider('anthropic');
                                if (user?.uid) saveUserSettings(user.uid, { aiProvider: 'anthropic' });
                              }}
                              className="flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-all"
                              style={aiProvider === 'anthropic' ? {
                                background: 'rgba(99, 102, 241, 0.2)',
                                color: 'rgb(165, 180, 252)',
                                border: '1px solid rgba(99, 102, 241, 0.5)'
                              } : {
                                background: 'var(--bg-interactive)',
                                color: 'var(--text-secondary)',
                                border: '1px solid transparent'
                              }}
                            >
                              Claude
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setAiProvider('openai');
                                if (user?.uid) saveUserSettings(user.uid, { aiProvider: 'openai' });
                              }}
                              className="flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-all"
                              style={aiProvider === 'openai' ? {
                                background: 'rgba(99, 102, 241, 0.2)',
                                color: 'rgb(165, 180, 252)',
                                border: '1px solid rgba(99, 102, 241, 0.5)'
                              } : {
                                background: 'var(--bg-interactive)',
                                color: 'var(--text-secondary)',
                                border: '1px solid transparent'
                              }}
                            >
                              GPT
                            </button>
                          </div>
                          <div className="relative">
                            <select
                              value={aiModel}
                              onChange={(e) => {
                                setAiModel(e.target.value);
                                if (user?.uid) saveUserSettings(user.uid, { aiModel: e.target.value });
                              }}
                              className="w-full px-3 py-2 rounded-lg text-sm appearance-none cursor-pointer focus:outline-none"
                              style={{
                                background: 'var(--bg-interactive)',
                                border: '1px solid var(--border-subtle)',
                                color: 'var(--text-primary)'
                              }}
                            >
                              {Object.entries(availableModels).map(([id, name]) => (
                                <option key={id} value={id}>{name}</option>
                              ))}
                            </select>
                            <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                {/* ── Drafting Preferences ─────────────────────────── */}
                <div style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                  <button
                    type="button"
                    onClick={() => setShowDraftingSettings(!showDraftingSettings)}
                    className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/5 transition-colors"
                  >
                    <div className="flex items-center gap-2.5">
                      <Edit3 className="w-4 h-4" style={{ color: 'rgb(168, 85, 247)' }} />
                      <span className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Drafting Preferences</span>
                    </div>
                    <ChevronDown
                      className={`w-4 h-4 transition-transform ${showDraftingSettings ? 'rotate-180' : ''}`}
                      style={{ color: 'var(--text-muted)' }}
                    />
                  </button>

                  <AnimatePresence>
                    {showDraftingSettings && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.2 }}
                        className="overflow-hidden"
                      >
                        <div className="px-4 pb-3 space-y-4">
                          {/* User Identity */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Your Name <span className="font-normal" style={{ color: 'var(--text-muted)' }}>(for sign-offs)</span>
                            </label>
                            <input
                              type="text"
                              value={aiDraftingPreferences.userName}
                              onChange={(e) => updateDraftingPreferences({ userName: e.target.value })}
                              placeholder="e.g., Greg Kestin"
                              className="w-full px-3 py-2 rounded-lg text-sm focus:outline-none focus:ring-1"
                              style={{
                                background: 'var(--bg-interactive)',
                                border: '1px solid var(--border-subtle)',
                                color: 'var(--text-primary)'
                              }}
                            />
                          </div>

                          {/* Tone */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Tone <span className="font-normal" style={{ color: 'var(--text-muted)' }}>(select any)</span>
                            </label>
                            <div className="grid grid-cols-2 gap-1.5">
                              {(['professional', 'friendly', 'casual', 'formal'] as DraftTone[]).map((t) => {
                                const isSelected = aiDraftingPreferences.tones?.includes(t);
                                return (
                                  <button
                                    key={t}
                                    type="button"
                                    title={toneTooltips[t]}
                                    onClick={() => {
                                      const currentTones = aiDraftingPreferences.tones || [];
                                      const newTones = isSelected
                                        ? currentTones.filter(tone => tone !== t)
                                        : [...currentTones, t];
                                      updateDraftingPreferences({ tones: newTones });
                                    }}
                                    className="px-2 py-1.5 rounded-lg text-xs font-medium transition-all capitalize"
                                    style={isSelected ? {
                                      background: 'rgba(168, 85, 247, 0.2)',
                                      color: 'rgb(216, 180, 254)',
                                      border: '1px solid rgba(168, 85, 247, 0.5)'
                                    } : {
                                      background: 'var(--bg-interactive)',
                                      color: 'var(--text-secondary)',
                                      border: '1px solid transparent'
                                    }}
                                  >
                                    {t}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          {/* Length */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Message Length
                            </label>
                            <div className="flex gap-1.5">
                              {(['brief', 'moderate', 'detailed'] as DraftLength[]).map((l) => (
                                <button
                                  key={l}
                                  type="button"
                                  title={lengthTooltips[l]}
                                  onClick={() => {
                                    const newLength = aiDraftingPreferences.length === l ? undefined : l;
                                    updateDraftingPreferences({ length: newLength });
                                  }}
                                  className="flex-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-all capitalize"
                                  style={aiDraftingPreferences.length === l ? {
                                    background: 'rgba(6, 182, 212, 0.2)',
                                    color: 'rgb(103, 232, 249)',
                                    border: '1px solid rgba(6, 182, 212, 0.5)'
                                  } : {
                                    background: 'var(--bg-interactive)',
                                    color: 'var(--text-secondary)',
                                    border: '1px solid transparent'
                                  }}
                                >
                                  {l}
                                </button>
                              ))}
                            </div>
                          </div>

                          {/* Exclamations */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Exclamation Marks
                            </label>
                            <div className="flex gap-1.5">
                              <button
                                type="button"
                                title='Prompt: "You may use exclamation marks where appropriate to convey enthusiasm or warmth."'
                                onClick={() => updateDraftingPreferences({ useExclamations: aiDraftingPreferences.useExclamations === true ? undefined : true })}
                                className="flex-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-all"
                                style={aiDraftingPreferences.useExclamations === true ? {
                                  background: 'rgba(34, 197, 94, 0.2)',
                                  color: 'rgb(134, 239, 172)',
                                  border: '1px solid rgba(34, 197, 94, 0.5)'
                                } : {
                                  background: 'var(--bg-interactive)',
                                  color: 'var(--text-secondary)',
                                  border: '1px solid transparent'
                                }}
                              >
                                Use them!
                              </button>
                              <button
                                type="button"
                                title='Prompt: "Avoid using exclamation marks. Keep punctuation understated."'
                                onClick={() => updateDraftingPreferences({ useExclamations: aiDraftingPreferences.useExclamations === false ? undefined : false })}
                                className="flex-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-all"
                                style={aiDraftingPreferences.useExclamations === false ? {
                                  background: 'rgba(239, 68, 68, 0.2)',
                                  color: 'rgb(252, 165, 165)',
                                  border: '1px solid rgba(239, 68, 68, 0.5)'
                                } : {
                                  background: 'var(--bg-interactive)',
                                  color: 'var(--text-secondary)',
                                  border: '1px solid transparent'
                                }}
                              >
                                Avoid
                              </button>
                            </div>
                          </div>

                          {/* Sign-off style */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Sign-off Style
                            </label>
                            <div className="relative">
                              <select
                                value={aiDraftingPreferences.signOffStyle}
                                onChange={(e) => updateDraftingPreferences({ signOffStyle: e.target.value as SignOffStyle })}
                                className="w-full px-2 py-1.5 rounded-lg text-xs appearance-none cursor-pointer focus:outline-none"
                                style={{
                                  background: 'var(--bg-interactive)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-primary)'
                                }}
                              >
                                <option value="none">No sign-off</option>
                                <option value="best">Best, [Name]</option>
                                <option value="thanks">Thanks, [Name]</option>
                                <option value="regards">Regards, [Name]</option>
                                <option value="cheers">Cheers, [Name]</option>
                                <option value="custom">Custom...</option>
                              </select>
                              <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
                            </div>
                            {aiDraftingPreferences.signOffStyle === 'custom' && (
                              <input
                                type="text"
                                value={aiDraftingPreferences.customSignOff || ''}
                                onChange={(e) => updateDraftingPreferences({ customSignOff: e.target.value })}
                                placeholder="e.g., Warmly, Greg"
                                className="w-full px-2 py-1.5 rounded-lg text-xs focus:outline-none focus:ring-1"
                                style={{
                                  background: 'var(--bg-interactive)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-primary)'
                                }}
                              />
                            )}
                          </div>

                          {/* Custom Instructions */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Custom Instructions
                            </label>
                            <textarea
                              value={aiDraftingPreferences.customInstructions || ''}
                              onChange={(e) => updateDraftingPreferences({ customInstructions: e.target.value })}
                              placeholder="e.g., Always be concise. Never use 'per our conversation'."
                              rows={3}
                              className="w-full px-2 py-1.5 rounded-lg text-xs focus:outline-none focus:ring-1 resize-none"
                              style={{
                                background: 'var(--bg-interactive)',
                                border: '1px solid var(--border-subtle)',
                                color: 'var(--text-primary)'
                              }}
                            />
                          </div>

                          {/* ── v2 intelligence: learned writing style ── */}
                          <StyleProfileSettings uid={user?.uid} />
                          {/* ─────────────────────────────────────────── */}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                {/* ── Voice (read-aloud + voice mode) ──────────────── */}
                <div style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                  <button
                    type="button"
                    onClick={() => setShowVoiceSettings(!showVoiceSettings)}
                    className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/5 transition-colors"
                  >
                    <div className="flex items-center gap-2.5">
                      <Volume2 className="w-4 h-4" style={{ color: 'rgb(34, 197, 94)' }} />
                      <span className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Voice</span>
                    </div>
                    <ChevronDown
                      className={`w-4 h-4 transition-transform ${showVoiceSettings ? 'rotate-180' : ''}`}
                      style={{ color: 'var(--text-muted)' }}
                    />
                  </button>

                  <AnimatePresence>
                    {showVoiceSettings && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.2 }}
                        className="overflow-hidden"
                      >
                        <div className="px-4 pb-3 space-y-4">
                          {/* Natural (AI) vs System voice — applies to read-aloud; voice mode is always natural */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Read-aloud Voice
                            </label>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                title="ElevenLabs voice (falls back to the system voice automatically if unavailable)"
                                onClick={() => updateVoiceSettings({ useNaturalVoice: true })}
                                className="flex-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-all"
                                style={voiceSettings.useNaturalVoice ? {
                                  background: 'rgba(34, 197, 94, 0.2)',
                                  color: 'rgb(134, 239, 172)',
                                  border: '1px solid rgba(34, 197, 94, 0.5)'
                                } : {
                                  background: 'var(--bg-interactive)',
                                  color: 'var(--text-secondary)',
                                  border: '1px solid transparent'
                                }}
                              >
                                Natural (AI)
                              </button>
                              <button
                                type="button"
                                title="Your device's built-in voice (instant, offline)"
                                onClick={() => updateVoiceSettings({ useNaturalVoice: false })}
                                className="flex-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-all"
                                style={!voiceSettings.useNaturalVoice ? {
                                  background: 'rgba(34, 197, 94, 0.2)',
                                  color: 'rgb(134, 239, 172)',
                                  border: '1px solid rgba(34, 197, 94, 0.5)'
                                } : {
                                  background: 'var(--bg-interactive)',
                                  color: 'var(--text-secondary)',
                                  border: '1px solid transparent'
                                }}
                              >
                                System
                              </button>
                            </div>
                          </div>

                          {/* Voice selection (ElevenLabs) — used by read-aloud (when Natural) and voice mode */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              ElevenLabs voice
                            </label>
                            <div className="relative">
                              <select
                                value={voiceSettings.voiceId}
                                onChange={(e) => updateVoiceSettings({ voiceId: e.target.value })}
                                className="w-full px-2 py-1.5 rounded-lg text-xs appearance-none cursor-pointer focus:outline-none"
                                style={{
                                  background: 'var(--bg-interactive)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-primary)'
                                }}
                              >
                                {ELEVENLABS_VOICES.map(v => (
                                  <option key={v.id} value={v.id}>{v.name} ({v.description})</option>
                                ))}
                              </select>
                              <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
                            </div>
                          </div>

                          {/* Speed */}
                          <div className="space-y-2">
                            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                              Speed: {voiceSettings.speed.toFixed(1)}x
                            </label>
                            <input
                              type="range"
                              min={SPEED_MIN}
                              max={SPEED_MAX}
                              step="0.1"
                              value={voiceSettings.speed}
                              onChange={(e) => updateVoiceSettings({ speed: parseFloat(e.target.value) })}
                              className="w-full h-1.5 rounded-lg appearance-none cursor-pointer"
                              style={{
                                background: `linear-gradient(to right, rgb(34, 197, 94) 0%, rgb(34, 197, 94) ${((voiceSettings.speed - SPEED_MIN) / (SPEED_MAX - SPEED_MIN)) * 100}%, var(--bg-interactive) ${((voiceSettings.speed - SPEED_MIN) / (SPEED_MAX - SPEED_MIN)) * 100}%, var(--bg-interactive) 100%)`,
                                accentColor: 'rgb(34, 197, 94)'
                              }}
                            />
                            <div className="flex justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
                              <span>{SPEED_MIN.toFixed(1)}x</span>
                              <span>1.0x</span>
                              <span>{SPEED_MAX.toFixed(1)}x</span>
                            </div>
                          </div>

                          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            One voice and speed for read-aloud and voice mode. ElevenLabs speaks between 0.7x and 1.2x; the rest is playback speed.
                          </p>

                          {/* ── Voice mode (v3): providers, interruption, instant commands, timings ── */}
                          <div className="pt-3 space-y-4" style={{ borderTop: '1px solid var(--border-subtle)' }}>
                            <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Voice mode</p>

                            <VoiceSelect
                              label="Speech recognition"
                              value={voiceSettings.sttProvider}
                              onChange={(v) => updateVoiceSettings({ sttProvider: v as VoiceSettings['sttProvider'] })}
                              options={[
                                { value: 'auto', label: 'Auto (Deepgram Flux, then ElevenLabs, then browser)' },
                                { value: 'deepgram-flux', label: 'Deepgram Flux' },
                                { value: 'elevenlabs-scribe', label: 'ElevenLabs Scribe' },
                                { value: 'webspeech', label: 'Browser (no voice interruption)' },
                              ]}
                            />

                            <VoiceSelect
                              label="Voice"
                              value={voiceSettings.ttsProvider}
                              onChange={(v) => updateVoiceSettings({ ttsProvider: v as VoiceSettings['ttsProvider'] })}
                              options={[
                                { value: 'auto', label: 'Auto (ElevenLabs, then Deepgram, then system)' },
                                { value: 'elevenlabs', label: 'ElevenLabs (exact captions)' },
                                { value: 'deepgram-aura', label: 'Deepgram (fastest)' },
                                { value: 'webspeech', label: 'System voice' },
                              ]}
                            />

                            <VoiceSelect
                              label="Deepgram voice"
                              value={voiceSettings.deepgramVoice}
                              onChange={(v) => updateVoiceSettings({ deepgramVoice: v })}
                              options={DEEPGRAM_VOICES.map(v => ({ value: v.id, label: `${v.name} (${v.description})` }))}
                            />

                            <VoiceToggle
                              label="Interrupt by voice"
                              hint="Talk over the agent to stop it. Turn off with loud speakers: tap the mic to interrupt instead."
                              checked={voiceSettings.voiceInterrupt}
                              onChange={(v) => updateVoiceSettings({ voiceInterrupt: v })}
                            />
                            <VoiceToggle
                              label="Instant commands"
                              hint={'"Archive it", "skip", "undo", "read it", "send it" run right away, without waiting for the model.'}
                              checked={voiceSettings.instantCommands}
                              onChange={(v) => updateVoiceSettings({ instantCommands: v })}
                            />
                            <VoiceSelect
                              label="Auto-pause when idle"
                              value={String(voiceSettings.autoPauseMinutes)}
                              onChange={(v) => updateVoiceSettings({ autoPauseMinutes: Number(v) as VoiceSettings['autoPauseMinutes'] })}
                              options={[
                                { value: '2', label: 'After 2 minutes' },
                                { value: '5', label: 'After 5 minutes' },
                                { value: '15', label: 'After 15 minutes' },
                                { value: '0', label: 'Never' },
                              ]}
                              hint="Closes the mic and the voice connections when nobody has spoken for a while. One tap resumes."
                            />
                            <VoiceToggle
                              label="Show timings"
                              hint="A small line under the voice controls: heard→sent, first event, first audio, providers."
                              checked={voiceSettings.showTimings}
                              onChange={(v) => updateVoiceSettings({ showTimings: v })}
                            />
                            <VoiceToggle
                              label="Focus screen"
                              hint="One email at a time: what you hear lands in its card; actions, receipts and reading in place. Off: the conversation transcript."
                              checked={voiceSettings.focusScreen}
                              onChange={(v) => updateVoiceSettings({ focusScreen: v })}
                            />
                            <VoiceToggle
                              label="Tap opens and reads aloud"
                              hint="On the focus screen, tapping an email's text opens the reading view and starts reading."
                              checked={voiceSettings.tapReads}
                              onChange={(v) => updateVoiceSettings({ tapReads: v })}
                            />

                            {/* Voice brain model: the caller hears time-to-first-token, so the fast model is the default */}
                            <VoiceSelect
                              label="Voice agent model"
                              value={voiceAgentModel}
                              onChange={updateVoiceAgentModel}
                              options={VOICE_MODEL_CHOICES.map(m => ({ value: m.id, label: m.label }))}
                              hint="Applies to spoken turns from the next one. Text chat keeps using the AI Model above."
                            />
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

              </div>

              {/* ── Agent activity (receipts, errors, voice turn timings) — voice mode always runs on the brain ── */}
              <div style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                <button
                  type="button"
                  onClick={() => setShowAgentActivity(!showAgentActivity)}
                  className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/5 transition-colors"
                >
                  <div className="flex items-center gap-2.5">
                    <Activity className="w-4 h-4" style={{ color: 'rgb(251, 191, 36)' }} />
                    <span className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Agent activity</span>
                  </div>
                  <ChevronDown
                    className={`w-4 h-4 transition-transform ${showAgentActivity ? 'rotate-180' : ''}`}
                    style={{ color: 'var(--text-muted)' }}
                  />
                </button>
                <AnimatePresence>
                  {showAgentActivity && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.2 }}
                      className="overflow-hidden"
                    >
                      <AgentDiagnostics />
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* Agent v2 toggle (beta) */}
              <button
                type="button"
                onClick={() => updateAgentV2(!agentV2)}
                className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/5 transition-colors"
                style={{ borderBottom: '1px solid var(--border-subtle)' }}
                title="Use the server-side agent for text chat too (voice mode always uses it). Needs the v2 env vars — see docs/runbook/brain.md. Off = classic (v1) text chat."
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Sparkles className="w-4 h-4 flex-shrink-0 self-start mt-0.5" style={{ color: 'rgb(6, 182, 212)' }} />
                  <span className="flex flex-col min-w-0 text-left">
                    <span className="text-xs font-medium uppercase tracking-wide truncate" style={{ color: 'var(--text-secondary)' }}>
                      Agent v2 — beta
                    </span>
                    <span className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                      Text chat on the server-side agent (voice mode always uses it). Needs the v2 env vars — see docs/runbook/brain.md
                    </span>
                  </span>
                </div>
                <span
                  className="relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors"
                  style={{ background: agentV2 ? 'rgb(6, 182, 212)' : 'var(--bg-interactive)' }}
                >
                  <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${agentV2 ? 'translate-x-4' : 'translate-x-0.5'}`} />
                </span>
              </button>

              {/* Sign out */}
              <button
                onClick={signOut}
                className="w-full flex items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-white/5"
                style={{ color: 'var(--text-secondary)' }}
              >
                <LogOut className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
                <span className="text-sm">Sign out</span>
              </button>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* Gmail re-auth banner (7-day token expiry) — takes the safe-area inset when shown */}
      <ReconnectBanner />

      {/* Top bar */}
      <div className={`flex items-center justify-between px-3 pb-2.5 ${gmailAuthStatus === 'reauth_required' ? 'pt-2' : 'safe-top'}`} style={{ background: 'var(--bg-sidebar)', borderBottom: '1px solid var(--border-subtle)' }}>
        <div className="@container flex-1 min-w-0 flex items-center gap-1">
          {/* FloMail logo - always visible, always clickable to go to inbox */}
          <button
            type="button"
            onClick={handleGoToInbox}
            className="flex items-center gap-1.5 hover:opacity-80 active:scale-95 transition-all mr-2 cursor-pointer z-10"
            title="Go to Inbox"
          >
            <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-purple-500 to-cyan-500 flex items-center justify-center flex-shrink-0">
              <span className="text-white font-bold text-xs">F</span>
            </div>
            {currentView === 'inbox' && (
              <span className="font-semibold flex-shrink-0 text-sm" style={{ color: 'var(--text-primary)' }}>FloMail</span>
            )}
          </button>
          
          {currentView !== 'inbox' && (
            <>
              {/* Current folder indicator - clickable to go back */}
              {(() => {
                // Show "Snoozed" if viewing a snoozed thread from All Mail or search
                const isSnoozedThread = selectedThread && hasSnoozedLabel(selectedThread);
                const displayFolder = isSnoozedThread && currentMailFolder !== 'snoozed' 
                  ? 'Snoozed' 
                  : FOLDER_LABELS[currentMailFolder];
                
                return (
                  <motion.button
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={handleBackToList}
                    className="flex items-center gap-1.5 px-2 py-1 rounded-lg cursor-pointer hover:bg-blue-500/10 transition-colors"
                    style={{ background: 'var(--bg-interactive)' }}
                    title={`Back to ${FOLDER_LABELS[currentMailFolder]}`}
                  >
                    <span className={`text-xs font-medium ${isSnoozedThread && currentMailFolder !== 'snoozed' ? 'text-amber-400' : 'text-blue-400'}`}>
                      {displayFolder}
                    </span>
                    {/* Voice mode on the inbox has no thread open: no position to show */}
                    {selectedThread && (
                      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        {currentThreadIndexRef.current + 1}/{folderThreads.length || allThreads.length}
                      </span>
                    )}
                  </motion.button>
                );
              })()}
              
              {/* Previous/Next navigation - collapse to icons on narrow screens */}
              <div className="flex items-center gap-1 ml-1">
                <motion.button
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={handlePreviousEmail}
                  className="flex items-center gap-1 px-1.5 @md:px-2 py-1.5 rounded-lg transition-colors"
                  style={{ background: 'var(--bg-interactive)', color: 'var(--text-secondary)' }}
                  title={`Previous in ${FOLDER_LABELS[currentMailFolder]}`}
                >
                  <ChevronLeft className="w-4 h-4" />
                  <span className="text-xs font-medium hidden @md:inline">Prev</span>
                </motion.button>
                <motion.button
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={handleNextEmail}
                  className="flex items-center gap-1 px-1.5 @md:px-2 py-1.5 rounded-lg transition-colors"
                  style={{ background: 'var(--bg-interactive)', color: 'var(--text-secondary)' }}
                  title={`Next in ${FOLDER_LABELS[currentMailFolder]}`}
                >
                  <span className="text-xs font-medium hidden @md:inline">Next</span>
                  <ChevronRight className="w-4 h-4" />
                </motion.button>
              </div>
              
              {/* Quick snooze */}
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => setSnoozePickerOpen(true)}
                className="p-2 ml-1 rounded-lg transition-colors hover:text-amber-400"
                style={{ color: 'var(--text-muted)' }}
                title="Snooze"
              >
                <Clock className="w-4 h-4" />
              </motion.button>
              
              {/* Quick archive */}
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={handleTopBarArchive}
                className="p-2 rounded-lg transition-colors hover:text-blue-400"
                style={{ color: 'var(--text-muted)' }}
                title="Archive"
              >
                <Archive className="w-4 h-4" />
              </motion.button>

              {/* Voice mode toggle */}
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => {
                  if (isVoiceMode) {
                    handleExitVoiceMode();
                    return;
                  }
                  // Inside the tap: iOS only lets audio start from a user gesture.
                  primeVoiceAudio();
                  setIsVoiceMode(true);
                }}
                className={`relative p-2 rounded-lg transition-colors ${
                  isVoiceMode
                    ? 'bg-purple-500/20 text-purple-400 hover:bg-purple-500/30'
                    : 'hover:text-purple-400'
                }`}
                style={{ color: isVoiceMode ? undefined : 'var(--text-muted)' }}
                title={isVoiceMode ? 'Switch to chat mode' : 'Switch to voice mode'}
              >
                <AudioLines className="w-4 h-4" />
              </motion.button>
            </>
          )}
        </div>

        {/* Search bar - full width in center when on inbox view */}
        {currentView === 'inbox' && (
          <div className="flex-1 ml-2 mr-3">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4" style={{ color: 'var(--text-muted)' }} />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search mail..."
                className="w-full pl-9 pr-8 py-1.5 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/40 transition-all"
                style={{ 
                  background: 'var(--bg-interactive)', 
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)'
                }}
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded-full hover:bg-white/10 transition-colors"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        )}

        <div className="flex items-center gap-2 flex-shrink-0">
          {/* Voice mode from the inbox: no thread open, the brain starts with the brief */}
          {currentView === 'inbox' && (
            <motion.button
              whileHover={{ scale: 1.05 }}
              whileTap={{ scale: 0.95 }}
              onClick={handleStartVoiceFromInbox}
              className="p-2 rounded-lg transition-colors hover:text-purple-400"
              style={{ color: 'var(--text-muted)' }}
              title="Voice mode"
              aria-label="Start voice mode"
            >
              <AudioLines className="w-4 h-4" />
            </motion.button>
          )}
          {/* Profile */}
          <button
            onClick={() => setShowProfile(!showProfile)}
            className="relative"
          >
            <UserAvatar user={user} />
          </button>
        </div>
      </div>

      {/* Main content area */}
      <div className="flex-1 overflow-hidden relative">
        {currentView === 'inbox' && (
          <div className="absolute inset-0">
            <InboxList
              key={refreshKey} // Change key to force remount/refresh
              onSelectThread={handleSelectThread}
              selectedThreadId={selectedThread?.id}
              defaultFolder={currentMailFolder}
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery('')}
              onFolderChange={setCurrentMailFolder}
              onRegisterLoadMore={handleRegisterLoadMore}
              onThreadsUpdate={handleThreadsUpdate}
              importantUnreadCount={inboxUnreadCount}
              /* v2 intelligence: Brief card at the top of the inbox list */
              topSlot={
                <InboxBriefSlot
                  uid={user?.uid}
                  enabled={currentMailFolder === 'inbox' && !searchQuery.trim()}
                  onOpenThread={handleOpenThreadById}
                  onStartTriage={handleStartTriage}
                  onNudge={handleNudge}
                  onInboxChanged={() => { emailCache.invalidateFolder('inbox'); triggerRefresh(); }}
                />
              }
            />
          </div>
        )}

        {currentView === 'chat' && !selectedThread && !isVoiceMode && !isComposeMode && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Loader2 className="w-8 h-8 animate-spin text-blue-400" />
          </div>
        )}

        {currentView === 'chat' && !selectedThread && !isVoiceMode && isComposeMode && (
          <div className="absolute inset-0">
            <ChatInterface
              folder={currentMailFolder}
              provider={aiProvider}
              model={aiModel}
              draftingPreferences={aiDraftingPreferences}
              onDraftCreated={handleDraftCreated}
              onSendEmail={handleSendEmail}
              onSaveDraft={handleSaveDraft}
              onDeleteDraft={handleDeleteDraft}
              onGoToInbox={handleGoToInbox}
              agentV2={agentV2}
              onNavigateToThread={handleNavigateToThread}
            />
          </div>
        )}

        {currentView === 'chat' && selectedThread && !isVoiceMode && (
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div
              key={selectedThread.id}
              className="absolute inset-0 will-change-transform"
              initial={{ x: navigationDirection === 'forward' ? '100%' : '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: navigationDirection === 'forward' ? '-100%' : '100%' }}
              transition={{
                type: "tween",
                duration: 0.18,
                ease: [0.25, 0.1, 0.25, 1]
              }}
              onAnimationComplete={() => setIsTransitioning(false)}
            >
              <ChatInterface
                thread={selectedThread || undefined}
                folder={currentMailFolder}
                provider={aiProvider}
                model={aiModel}
                draftingPreferences={aiDraftingPreferences}
                onDraftCreated={handleDraftCreated}
                onSendEmail={handleSendEmail}
                onSaveDraft={handleSaveDraft}
                onDeleteDraft={handleDeleteDraft}
                onArchive={handleArchive}
                onMoveToInbox={handleMoveToInbox}
                onStar={handleStar}
                onUnstar={handleUnstar}
                onSnooze={handleSnoozeFromChat}
                onOpenSnoozePicker={() => setSnoozePickerOpen(true)}
                onNextEmail={handleNextEmail}
                onPreviousEmail={handlePreviousEmail}
                onGoToInbox={handleGoToInbox}
                onRegisterArchiveHandler={(handler) => { archiveHandlerRef.current = handler; }}
                agentV2={agentV2}
                navQueue={navThreads.map(t => t.id)}
                onNavigateToThread={handleNavigateToThread}
                onAgentAction={handleAgentAction}
              />
            </motion.div>
          </AnimatePresence>
        )}

        {/* Voice mode always runs on the brain (voice v3), whatever the text-mode toggle says */}
        {currentView === 'chat' && isVoiceMode && (
          <div className="absolute inset-0">
            <VoiceMode
              thread={selectedThread || undefined}
              folder={currentMailFolder}
              navQueue={navThreads.map(t => t.id)}
              onPreviousEmail={handlePreviousEmail}
              onNextEmail={handleNextEmail}
              onGoToInbox={handleVoiceGoToInbox}
              onNavigateToThread={handleNavigateToThread}
              onAgentAction={handleAgentAction}
              onExitVoiceMode={handleExitVoiceMode}
              voiceSettings={voiceSettings}
              voiceAgentModel={voiceAgentModel}
              listThreads={navThreads}
            />
          </div>
        )}
      </div>

      {/* Bottom safe area */}
      <div className="safe-bottom" />

      {/* Floating compose button - bottom right, only on inbox view */}
      <AnimatePresence>
        {currentView === 'inbox' && (
          <motion.button
            initial={{ opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.8 }}
            whileHover={{ scale: 1.1 }}
            whileTap={{ scale: 0.95 }}
            onClick={() => {
              setSelectedThread(null);
              setCurrentDraft(null);
              setIsComposeMode(true);
              setCurrentView('chat');
            }}
            className="fixed bottom-6 right-6 z-40 w-14 h-14 rounded-full shadow-lg flex items-center justify-center text-white transition-all group"
            style={{ 
              background: 'linear-gradient(135deg, rgb(168, 85, 247), rgb(6, 182, 212))',
              boxShadow: '0 4px 20px rgba(168, 85, 247, 0.4)'
            }}
            title="Compose new message"
          >
            <Pencil className="w-6 h-6" />
            {/* Hover tooltip */}
            <span className="absolute right-full mr-3 px-2.5 py-1.5 text-sm font-medium rounded-lg whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
              style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}>
              Compose
            </span>
          </motion.button>
        )}
      </AnimatePresence>

      {/* Snooze Picker Modal */}
      <SnoozePicker
        isOpen={snoozePickerOpen}
        onClose={() => setSnoozePickerOpen(false)}
        onSelect={handleSnooze}
        isLoading={false}
      />

      {/* Floating TTS mini-player (shows when original controls scroll out of view) */}
      <FloatingTTSMiniPlayer />

      {/* ── v2 intelligence: "New from X — subject" toast (Gmail push → Firestore events) ── */}
      <NewMailToast
        uid={user?.uid}
        onOpen={handleOpenThreadById}
        onNewMail={() => { emailCache.invalidateFolder('inbox'); if (currentView === 'inbox') triggerRefresh(); }}
      />
      {/* ───────────────────────────────────────────────────────────────────────────── */}

      {/* Error toast for failed background operations */}
      <AnimatePresence>
        {errorToast && (
          <motion.div
            initial={{ opacity: 0, y: 50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 50 }}
            transition={{ duration: 0.2 }}
            className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-xl shadow-lg"
            style={{ background: 'rgba(239, 68, 68, 0.9)', color: 'white' }}
          >
            <span className="text-sm font-medium">{errorToast}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
