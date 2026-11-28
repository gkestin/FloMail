/**
 * Scripted brain + injected grants for the dev voice harness
 * (src/app/dev/voice-harness). Nothing here is imported by the app itself.
 *
 *   window.__voiceGrants   VoiceGrants | VoiceGrants[] | (request) => VoiceGrants
 *   ?grants=<base64 JSON>  the same, for LIVE runs with real short-lived tokens
 *   window.__mockTurn      (request) => Array<{ delayMs, event }>
 *   window.__mockAction    (kind) => { ok, events, spoken? }   (POST /api/agent/action)
 *   window.__openThread    (id | null) → "the user opened this thread by hand"
 */
import type { TurnRequest } from '@/lib/agent-client';
import type { UIEvent } from '@/lib/agent/types';
import type { VoiceGrants, VoiceTokenRequest } from '@/lib/voice/contract';
import type { UndoSendResult } from '@/lib/voice/engine';

export interface MockStep {
  delayMs: number;
  event: UIEvent;
}

type GrantSource = VoiceGrants | VoiceGrants[] | ((request: VoiceTokenRequest) => VoiceGrants | Promise<VoiceGrants>);

declare global {
  interface Window {
    __voiceGrants?: GrantSource;
    __mockTurn?: (request: TurnRequest) => MockStep[];
    __mockAction?: (kind: string) => UndoSendResult | Promise<UndoSendResult>;
    /** POST /api/agent/commit-pending: the commit's answer (default: nothing to commit). */
    __mockCommitPending?: (kind: string, id: string) => MockCommit | Promise<MockCommit>;
    __openThread?: (threadId: string | null) => void;
    __voiceTrace?: Array<Record<string, unknown>>;
    __voiceProbe?: () => unknown;
  }
}

const NOTHING: VoiceGrants = { available: { stt: [], tts: [] } };

/** The harness "mailbox": enough to show a header and to navigate. */
export const HARNESS_THREADS: Record<string, { sender: string; subject: string }> = {
  t1: { sender: 'Klarna', subject: 'Use Klarna everywhere' },
  t2: { sender: 'Parth Nikumbh', subject: 'Thanksgiving dinner' },
};

type MockCommit = { status?: string; events: UIEvent[]; spoken?: string; commitAt?: number };

/** POST /api/agent/commit-pending in the harness: scripted by the run, otherwise nothing to commit. */
export async function mockCommitPending(kind: string, id: string): Promise<{ status: string; events: UIEvent[]; spoken?: string; commitAt?: number }> {
  const scripted = window.__mockCommitPending;
  if (!scripted) return { status: 'gone', events: [] };
  const r = await scripted(kind, id);
  return { status: r.status ?? 'done', events: r.events, ...(r.spoken ? { spoken: r.spoken } : {}), ...(r.commitAt ? { commitAt: r.commitAt } : {}) };
}

/** POST /api/agent/action in the harness: scripted by the run, otherwise "nothing was pending". */
export async function mockAction(kind: string): Promise<UndoSendResult> {
  const scripted = window.__mockAction;
  if (!scripted) return { ok: false, events: [] };
  return scripted(kind);
}

function fromQuery(): GrantSource | undefined {
  const raw = new URLSearchParams(window.location.search).get('grants');
  if (!raw) return undefined;
  try {
    const json = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json) as VoiceGrants | VoiceGrants[];
  } catch {
    return undefined;
  }
}

/** Grants are single-use: each list entry is handed out once, skipping excluded providers. */
export function createGrantSource(): (request: VoiceTokenRequest) => Promise<VoiceGrants> {
  let cached: GrantSource | undefined;
  const used = { stt: new Set<number>(), tts: new Set<number>() };
  return async (request) => {
    const source = window.__voiceGrants ?? (cached ??= fromQuery());
    if (!source) return NOTHING;
    if (typeof source === 'function') return source(request);
    const list = Array.isArray(source) ? source : [source];
    const out: VoiceGrants = { available: list[0]?.available ?? { stt: [], tts: [] }, notes: [] };
    if (request.want.includes('stt')) {
      const i = list.findIndex((g, n) => g.stt && !used.stt.has(n) && !request.exclude?.stt?.includes(g.stt.provider));
      if (i >= 0) {
        used.stt.add(i);
        out.stt = list[i].stt;
      }
    }
    if (request.want.includes('tts')) {
      const i = list.findIndex((g, n) => g.tts && !used.tts.has(n) && !request.exclude?.tts?.includes(g.tts.provider));
      if (i >= 0) {
        used.tts.add(i);
        out.tts = list[i].tts;
      }
    }
    return out;
  };
}

export const MOCK_EMAIL = [
  'Hi Greg, quick note about Thanksgiving. We are planning dinner for six on Thursday at our place.',
  'Could you bring the cranberry sauce you made last year? Everyone still talks about it, and the kids asked twice.',
  'Also, let me know if your parents are joining, so I can set the table for eight instead. Either way works for us.',
  'See you Thursday. Parth',
];

/** One realistic triage turn: tool chip → named receipt → model words → verbatim read-aloud. */
export function defaultMockTurn(request: TurnRequest): MockStep[] {
  if (request.event === 'open') {
    return [
      { delayMs: 120, event: { type: 'speak', kind: 'canned', text: 'Ready.' } },
      { delayMs: 10, event: { type: 'turn_metrics', metrics: { path: 'canned', totalMs: 130 } } },
      { delayMs: 5, event: { type: 'turn_done' } },
    ];
  }
  if (request.event === 'focus_changed') {
    return [
      { delayMs: 150, event: { type: 'speak', kind: 'intro', text: 'Parth Nikumbh, about Thanksgiving dinner on Thursday.' } },
      { delayMs: 5, event: { type: 'turn_done' } },
    ];
  }
  const reply = 'Archived. Next up is a note from Parth Nikumbh about Thanksgiving, and it is short. Here it is.';
  const deltas = reply.match(/\S+\s*/g) ?? [reply];
  const steps: MockStep[] = [
    { delayMs: 180, event: { type: 'tool_started', name: 'archive_thread', label: 'Archiving…' } },
    { delayMs: 260, event: { type: 'action', action: 'archive', threadIds: ['t1'], label: "Archived — Klarna: 'Use Klarna everywhere'", undoUntil: Date.now() + 5000 } },
    { delayMs: 15, event: { type: 'tool_finished', name: 'archive_thread', label: 'Archived', ok: true } },
  ];
  deltas.forEach((text, i) => steps.push({ delayMs: i === 0 ? 320 : 28, event: { type: 'assistant_text', text, final: false } }));
  steps.push({ delayMs: 20, event: { type: 'assistant_text', text: reply, final: true } });
  MOCK_EMAIL.forEach((text, part) =>
    steps.push({ delayMs: 15, event: { type: 'speak', kind: 'email', text, label: 'Parth Nikumbh', ref: { threadId: 't2', messageId: 'm2', part, parts: MOCK_EMAIL.length } } }),
  );
  steps.push({ delayMs: 10, event: { type: 'turn_metrics', metrics: { path: 'model', modelId: 'mock', firstTokenMs: 455, modelCalls: 1, toolMs: 275, totalMs: 1200 } } });
  steps.push({ delayMs: 5, event: { type: 'turn_done' } });
  return steps;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

/** Plays the script like the SSE stream would: ordered events with delays, abortable. */
export async function* mockStreamTurn(request: TurnRequest, signal: AbortSignal): AsyncGenerator<UIEvent> {
  const steps = (window.__mockTurn ?? defaultMockTurn)(request);
  for (const step of steps) {
    await sleep(step.delayMs, signal);
    yield step.event;
  }
}
