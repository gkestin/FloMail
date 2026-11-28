/**
 * POST /api/agent/turn — one turn of the brain, text or voice, streamed as SSE
 * UIEvents (`data: <json>\n\n`) in the order they happen. Body:
 *   { sessionId, mode: 'text' | 'voice', tz, modelId?, focus?, draft?,
 *     text?: string,                      // the final utterance exactly as displayed
 *     event?: 'open' | 'focus_changed' | 'card_action',  // voice, no words: session opened / opened by hand / a card button or key
 *     voice?: { interrupted?: { spokenText }, client?: ClientTurnMetrics, reflex?: boolean, turnId?: string,
 *               attention?, reading?, cardAction?, displayedThreadId? } }   (src/lib/voice/contract.ts VoiceTurnExtras)
 * Card buttons and keys come here as `card_action` turns (under the session lock, like any turn);
 * /api/agent/action keeps the undo_send fast path and the text-mode buttons.
 * `voice.turnId` (or a top-level `turnId`, any mode) makes the turn idempotent:
 * a re-sent request with the same id is never executed twice — it joins the
 * running turn, replays its events, or gets a resync of the current state.
 * While the stream is open and silent, a `: keep-alive` comment goes out every 10 s.
 * Exactly one of `text` / `event` is required. Every turn ends with
 * `turn_metrics` then `turn_done` (docs/VOICE-V3.md §5).
 */
import type { NextRequest } from 'next/server';
import { createSseResponse, type EventSink } from '@/lib/agent/events';
import { DIDNT_CATCH_THAT, isMeaningfulUtterance, parseDraftPatch, parseFocusPatch, parseMode, parseTurnEvent, parseTurnId, parseTz, parseVoiceExtras, readJson, requireSessionId, requireText } from '@/lib/agent/http';
import { recordAgentError, recordTurnMetrics } from '@/lib/agent/diagnostics';
import { runTurn } from '@/lib/agent/loop';
import type { AgentMode } from '@/lib/agent/types';
import type { ServerTurnMetrics } from '@/lib/voice/contract';
import { HttpError, errorResponse, requireUser } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * "..." / punctuation-only input (an ASR hiccup): one "say that again?" and
 * nothing else — the loop does not run, no tool is called, nothing enters the
 * conversation. Voice hears it (`speak`), text reads it (`assistant_text`).
 */
function answerWordlessTurn(sink: EventSink, mode: AgentMode, startedAt: number, turnId: string | undefined): ServerTurnMetrics {
  if (mode === 'voice') sink.emit({ type: 'speak', text: DIDNT_CATCH_THAT, kind: 'canned' });
  else sink.emit({ type: 'assistant_text', text: DIDNT_CATCH_THAT, final: true });
  const metrics: ServerTurnMetrics = { path: 'guard', totalMs: Date.now() - startedAt, ...(turnId ? { turnId } : {}) };
  sink.emit({ type: 'turn_metrics', metrics });
  sink.emit({ type: 'turn_done' });
  return metrics;
}

export async function POST(req: NextRequest): Promise<Response> {
  const startedAt = Date.now();
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const sessionId = requireSessionId(body.sessionId);
    const mode = parseMode(body.mode);
    const event = mode === 'voice' ? parseTurnEvent(body.event) : undefined;
    const text = event ? undefined : requireText(body.text);
    if (body.event !== undefined && !event) throw new HttpError(400, "event must be 'open', 'focus_changed' or 'card_action' (voice mode only)");
    const voice = mode === 'voice' ? parseVoiceExtras(body.voice) : undefined;
    if (event === 'card_action' && !voice?.cardAction) throw new HttpError(400, 'card_action needs voice.cardAction { kind, threadId }');
    const { response, sink } = createSseResponse();

    if (text !== undefined && !isMeaningfulUtterance(text)) {
      const metrics = answerWordlessTurn(sink, mode, startedAt, voice?.turnId);
      void recordTurnMetrics(user.uid, { sessionId, mode, utterance: text, server: metrics }, voice?.client).finally(() => void sink.close());
      return response;
    }

    void runTurn({
      uid: user.uid,
      userEmail: user.email,
      userName: user.name,
      mode,
      sessionId,
      userText: text,
      event,
      voice,
      turnId: parseTurnId(body),
      startedAt,
      tz: parseTz(body.tz),
      modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
      sink,
      signal: req.signal,
      focusPatch: parseFocusPatch(body.focus),
      draftPatch: parseDraftPatch(body.draft),
    })
      .catch(async (e) => {
        // runTurn reports its own failures; this is the net under it.
        await recordAgentError(user.uid, { where: 'turn-route', error: e, sessionId, turnText: text || event });
        sink.emit({ type: 'error', text: `The agent could not run this turn: ${e instanceof Error ? e.message : String(e)}` });
        sink.emit({ type: 'turn_done' });
      })
      .finally(() => void sink.close());

    return response;
  } catch (e) {
    return errorResponse(e);
  }
}
