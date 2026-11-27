'use client';

/**
 * "Agent activity" section for the settings dropdown (v2): the receipts view
 * from docs/UX-INTENT.md ("what did you do?" is always answerable) plus the
 * error ring buffer the server keeps when a turn fails. Data comes from
 * GET /api/agent/diagnostics; "Copy diagnostics" puts the raw JSON on the
 * clipboard for a bug report.
 */
import { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, Check, Copy, Loader2, RefreshCw } from 'lucide-react';
import { authedFetch } from '@/lib/api-client';
import type { AgentErrorRecord, SessionSnapshot } from '@/lib/agent/diagnostics';

interface DiagnosticsPayload {
  generatedAt: number;
  errors: AgentErrorRecord[];
  sessions: SessionSnapshot[];
}

function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

function sessionTitle(s: SessionSnapshot): string {
  const kind = s.id.split(':')[0];
  const label = kind === 'voice' ? 'Voice session' : kind === 'compose' ? 'Compose' : 'Thread chat';
  return `${label} · ${s.id.slice(0, 22)}${s.id.length > 22 ? '…' : ''}`;
}

function PendingSendLine({ s, now }: { s: SessionSnapshot; now: number }) {
  const p = s.pendingSend;
  if (!p) return null;
  const state = p.committing ? 'sending now' : p.commitAt > now ? `commits ${when(p.commitAt)}` : `overdue (attempts: ${p.attempts || 0})`;
  return (
    <div className="text-[11px]" style={{ color: 'rgb(251,191,36)' }}>
      Pending send to {p.to.join(', ')} — {state}
      {p.lastError ? ` — last error: ${p.lastError}` : ''}
    </div>
  );
}

function SessionCard({ s, now }: { s: SessionSnapshot; now: number }) {
  return (
    <div className="rounded-lg px-3 py-2 space-y-1" style={{ background: 'var(--bg-interactive)', border: '1px solid var(--border-subtle)' }}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium truncate" style={{ color: 'var(--text-primary)' }}>{sessionTitle(s)}</span>
        <span className="text-[11px] flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{when(s.updatedAt)}</span>
      </div>
      <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
        {s.focus.folder}{s.focus.threadId ? ` · thread ${s.focus.threadId.slice(0, 12)}` : ' · list'}
        {s.focus.queue.length ? ` · ${s.focus.index + 1}/${s.focus.queue.length}` : ''}
        {s.hasDraft ? ' · draft open' : ''} · {s.historyLength} msgs
      </div>
      <PendingSendLine s={s} now={now} />
      {s.ledger.length > 0 ? (
        <ul className="space-y-0.5 pt-1">
          {s.ledger.map((e, i) => (
            <li key={`${e.at}-${i}`} className="text-[11px] flex gap-2" style={{ color: 'var(--text-secondary)' }}>
              <span className="flex-shrink-0 opacity-60">{new Date(e.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span>
              <span className="truncate">{e.label}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="text-[11px] italic" style={{ color: 'var(--text-muted)' }}>No actions yet.</div>
      )}
    </div>
  );
}

function ErrorCard({ e }: { e: AgentErrorRecord }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" onClick={() => setOpen((v) => !v)} className="w-full text-left rounded-lg px-3 py-2" style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.25)' }}>
      <div className="flex items-start gap-2">
        <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-red-400" />
        <div className="min-w-0 flex-1">
          <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{when(e.at)} · {e.where}{e.sessionId ? ` · ${e.sessionId.slice(0, 18)}` : ''}</div>
          <div className={`text-xs text-red-300 ${open ? 'whitespace-pre-wrap break-words' : 'truncate'}`}>{e.message}</div>
          {open && e.turnText && <div className="text-[11px] mt-1" style={{ color: 'var(--text-secondary)' }}>User said: “{e.turnText}”</div>}
          {open && e.stack && <pre className="text-[10px] mt-1 whitespace-pre-wrap break-words opacity-70" style={{ color: 'var(--text-muted)' }}>{e.stack}</pre>}
        </div>
      </div>
    </button>
  );
}

export function AgentDiagnostics() {
  const [data, setData] = useState<DiagnosticsPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authedFetch('/api/agent/diagnostics');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData((await res.json()) as DiagnosticsPayload);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load diagnostics');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const copy = useCallback(async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify({ ...data, copiedAt: new Date().toISOString(), userAgent: navigator.userAgent }, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Clipboard unavailable');
    }
  }, [data]);

  return (
    <div className="px-4 pb-3 space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
          {data ? `Updated ${when(data.generatedAt)}` : loading ? 'Loading…' : ''}
        </span>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={() => void load()} disabled={loading} className="p-1.5 rounded-lg hover:bg-white/5 disabled:opacity-50" title="Refresh" style={{ color: 'var(--text-muted)' }}>
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          </button>
          <button type="button" onClick={() => void copy()} disabled={!data} className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs hover:bg-white/5 disabled:opacity-50" style={{ color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }}>
            {copied ? <Check className="w-3 h-3 text-green-400" /> : <Copy className="w-3 h-3" />}
            {copied ? 'Copied' : 'Copy diagnostics'}
          </button>
        </div>
      </div>

      {error && <div className="text-xs text-red-300">{error}</div>}

      {data && (
        <>
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
              <Activity className="w-3 h-3" /> Recent sessions
            </div>
            {data.sessions.length === 0 ? (
              <div className="text-xs italic" style={{ color: 'var(--text-muted)' }}>No agent sessions yet.</div>
            ) : (
              data.sessions.map((s) => <SessionCard key={s.id} s={s} now={data.generatedAt} />)
            )}
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
              <AlertTriangle className="w-3 h-3" /> Recent errors ({data.errors.length})
            </div>
            {data.errors.length === 0 ? (
              <div className="text-xs italic" style={{ color: 'var(--text-muted)' }}>None recorded.</div>
            ) : (
              <div className="space-y-1.5 max-h-64 overflow-y-auto">{data.errors.slice(0, 20).map((e, i) => <ErrorCard key={`${e.at}-${i}`} e={e} />)}</div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
