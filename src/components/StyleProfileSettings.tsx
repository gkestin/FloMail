'use client';

/**
 * Settings → Drafting Preferences block: "Learn my style from sent mail",
 * the learned summary, and an editable prompt block (saved via
 * POST /api/intelligence/style). Shows the exact text injected into the
 * drafting prompt, per UX-INTENT "show what settings do".
 */
import { useCallback, useEffect, useState } from 'react';
import { Loader2, Sparkles, Save, Check } from 'lucide-react';
import { authedJson } from '@/lib/api-client';

interface StyleProfileView {
  greetingHabits: string;
  signOff: string;
  formality: string;
  sentenceLength: string;
  typicalPhrases: string[];
  neverDoes: string[];
  recipientToneHints: { recipient: string; hint: string }[];
  exemplars: string[];
  promptText: string;
  generatedAt: number;
  sampleCount: number;
  promptTextEdited?: boolean;
}

const MAX = 900;

export function StyleProfileSettings({ uid }: { uid: string | undefined }) {
  const [profile, setProfile] = useState<StyleProfileView | null>(null);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const [learning, setLearning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    setLoading(true);
    authedJson<{ profile: StyleProfileView | null }>('/api/intelligence/style')
      .then((r) => {
        if (cancelled) return;
        setProfile(r.profile);
        setText(r.profile?.promptText || '');
      })
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : 'Could not load style profile'))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [uid]);

  const learn = useCallback(async () => {
    if (learning) return;
    setLearning(true);
    setError(null);
    try {
      const r = await authedJson<{ profile: StyleProfileView }>('/api/intelligence/style/learn', { method: 'POST', body: JSON.stringify({}) });
      setProfile(r.profile);
      setText(r.profile.promptText);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not learn your style');
    } finally {
      setLearning(false);
    }
  }, [learning]);

  const save = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const r = await authedJson<{ profile: StyleProfileView }>('/api/intelligence/style', { method: 'POST', body: JSON.stringify({ promptText: text }) });
      setProfile(r.profile);
      setText(r.profile.promptText);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  }, [saving, text]);

  const dirty = (profile?.promptText || '') !== text;

  return (
    <div className="space-y-2" style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '0.75rem' }}>
      <div className="flex items-center justify-between gap-2">
        <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
          Your Writing Style <span className="font-normal" style={{ color: 'var(--text-muted)' }}>(learned from sent mail)</span>
        </label>
        <button
          type="button"
          onClick={learn}
          disabled={learning || !uid}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
          style={{ background: 'rgba(168, 85, 247, 0.2)', color: 'rgb(216, 180, 254)', border: '1px solid rgba(168, 85, 247, 0.5)' }}
          title="Reads your last ~40 sent emails and summarises how you write. Nothing is sent anywhere else."
        >
          {learning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          {learning ? 'Learning…' : profile ? 'Re-learn' : 'Learn my style'}
        </button>
      </div>

      {loading && <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Loading…</div>}

      {profile && (
        <div className="text-xs space-y-0.5" style={{ color: 'var(--text-muted)' }}>
          <div>
            {profile.sampleCount > 0 ? `From ${profile.sampleCount} sent emails · ` : ''}
            {new Date(profile.generatedAt).toLocaleDateString()}
            {profile.promptTextEdited ? ' · edited by you' : ''}
          </div>
          {profile.formality && <div><span style={{ color: 'var(--text-secondary)' }}>Tone:</span> {profile.formality}</div>}
          {profile.signOff && <div><span style={{ color: 'var(--text-secondary)' }}>Sign-off:</span> {profile.signOff}</div>}
        </div>
      )}

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value.slice(0, MAX))}
        placeholder={profile ? '' : 'Click "Learn my style" or describe how you write. This text is added to the drafting prompt verbatim.'}
        rows={5}
        className="w-full px-2 py-1.5 rounded-lg text-xs focus:outline-none focus:ring-1 resize-y"
        style={{ background: 'var(--bg-interactive)', border: '1px solid var(--border-subtle)', color: 'var(--text-primary)' }}
      />
      <div className="flex items-center justify-between">
        <span className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>{text.length}/{MAX}</span>
        <button
          type="button"
          onClick={save}
          disabled={!dirty || saving || !uid}
          className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors disabled:opacity-40"
          style={{ background: 'var(--bg-interactive)', color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }}
        >
          {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : saved ? <Check className="w-3 h-3" /> : <Save className="w-3 h-3" />}
          {saved ? 'Saved' : 'Save'}
        </button>
      </div>
      {error && <div className="text-xs" style={{ color: 'rgb(252, 165, 165)' }}>{error}</div>}
    </div>
  );
}
