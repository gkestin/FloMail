'use client';

import { useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';

/**
 * Slim top banner shown while `gmailAuthStatus === 'reauth_required'`
 * (the 7-day refresh-token expiry of a Testing-status OAuth app, or a revoked
 * grant). One tap re-runs Google sign-in and returns to the same place; the
 * Firebase session and app state are kept (docs/UX-INTENT.md "Token expired").
 */
export function ReconnectBanner() {
  const { gmailAuthStatus, reconnectGmail, error } = useAuth();
  const [busy, setBusy] = useState(false);

  if (gmailAuthStatus !== 'reauth_required') return null;

  const onClick = () => {
    setBusy(true);
    reconnectGmail();
    // Web navigates away; native opens the system browser and comes back —
    // re-enable the button in case the user dismisses the browser.
    setTimeout(() => setBusy(false), 15_000);
  };

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="w-full flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium safe-top disabled:opacity-70"
      style={{ background: 'var(--warning)', color: '#1a1200' }}
      aria-live="polite"
    >
      {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <AlertTriangle className="w-4 h-4" />}
      <span>{busy ? 'Reconnecting…' : 'Gmail session expired — tap to reconnect'}</span>
      {!busy && <RefreshCw className="w-4 h-4 opacity-80" />}
      {error && !busy && <span className="sr-only">{error}</span>}
    </button>
  );
}
