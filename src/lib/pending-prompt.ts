'use client';

/**
 * One-shot hand-off from the Brief card ("Nudge") to the thread chat: the
 * card opens the thread and leaves a prompt here; ChatInterface sends it once
 * the thread's history has loaded. sessionStorage so it survives the URL push
 * but never a new tab.
 */
const KEY = 'flomail:pendingPrompt';

export interface PendingPrompt {
  threadId: string;
  prompt: string;
  at: number;
}

export function setPendingPrompt(threadId: string, prompt: string): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ threadId, prompt, at: Date.now() } satisfies PendingPrompt));
  } catch {
    /* storage unavailable */
  }
}

/** Returns and clears the prompt if it belongs to `threadId` and is < 2 min old. */
export function takePendingPrompt(threadId: string): string | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as PendingPrompt;
    if (p.threadId !== threadId) return null;
    sessionStorage.removeItem(KEY);
    if (Date.now() - p.at > 120_000) return null;
    return p.prompt;
  } catch {
    return null;
  }
}
