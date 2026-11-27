/**
 * OpenAI chat-completions-compatible handler for the ElevenLabs Custom LLM.
 *
 * ElevenLabs POSTs `{ messages, model, stream, tools?, elevenlabs_extra_body? }`
 * to the configured server URL (it may append `/chat/completions`; both paths
 * are routed here). We take ONLY the last user message (our session already
 * holds the history), run the brain with a Firestore event sink, and stream
 * back the spoken text as `choices[0].delta.content` chunks, then `[DONE]`.
 * Tools ElevenLabs passes are ignored — the brain owns its tools.
 *
 * Identity comes from `elevenlabs_extra_body` (set by the web app through
 * `customLlmExtraBody` at startSession): { uid, sessionId, tz, sessionToken }.
 * Headers `x-flomail-uid` / `x-flomail-session` / `x-flomail-tz` /
 * `x-flomail-token` (filled from dynamic variables via request_headers) are a
 * fallback.
 */
import 'server-only';
import type { NextRequest } from 'next/server';
import { FirestoreSink } from './events';
import { DIDNT_CATCH_THAT, asRecord, isMeaningfulUtterance, parseTz, readJson } from './http';
import { recordAgentError } from './diagnostics';
import { resolveModel } from './models';
import { runTurn } from './loop';
import { isValidSessionId } from './session';
import { verifyVoiceToken } from './voice-token';
import { adminAuth } from '@/lib/server/firebase-admin';
import { HttpError, errorResponse, requireCustomLlmSecret } from '@/lib/server/auth';

/** Spoken when a turn produced no text at all (tool-only turn or an early failure). */
const FALLBACK_SPOKEN = 'Done. Anything else?';

interface ChatMessage {
  role: string;
  content: string;
}

interface Identity {
  uid: string;
  sessionId: string;
  tz?: string;
  /** Voice model chosen in Settings (validated against the allow-list by resolveModel). */
  modelId?: string;
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = asRecord(part);
        return typeof p.text === 'string' ? p.text : '';
      })
      .join('');
  }
  return '';
}

function parseMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  return value.map((m) => {
    const r = asRecord(m);
    return { role: typeof r.role === 'string' ? r.role : 'user', content: contentToText(r.content) };
  });
}

function lastUserText(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && messages[i].content.trim()) return messages[i].content.trim();
  }
  return null;
}

function identityFrom(req: NextRequest, body: Record<string, unknown>): Identity {
  const extra = asRecord(body.elevenlabs_extra_body);
  const uid = typeof extra.uid === 'string' ? extra.uid : req.headers.get('x-flomail-uid') || '';
  const sessionId = typeof extra.sessionId === 'string' ? extra.sessionId : req.headers.get('x-flomail-session') || '';
  const tz = parseTz(typeof extra.tz === 'string' ? extra.tz : req.headers.get('x-flomail-tz') || undefined);
  const token = typeof extra.sessionToken === 'string' ? extra.sessionToken : req.headers.get('x-flomail-token') || '';
  if (!uid || !isValidSessionId(sessionId)) throw new HttpError(400, 'Missing uid/sessionId in elevenlabs_extra_body');
  if (!verifyVoiceToken(uid, sessionId, token)) throw new HttpError(401, 'Invalid or expired voice session token');
  // Not security-relevant: an unknown id falls back to the voice default inside resolveModel.
  const modelId = typeof extra.modelId === 'string' ? resolveModel(extra.modelId, 'voice').modelId : undefined;
  return { uid, sessionId, tz, modelId };
}

const userCache = new Map<string, { email: string; name?: string; at: number }>();
const USER_CACHE_MS = 10 * 60 * 1000;

async function lookupUser(uid: string): Promise<{ email: string; name?: string }> {
  const hit = userCache.get(uid);
  if (hit && Date.now() - hit.at < USER_CACHE_MS) return hit;
  const record = await adminAuth().getUser(uid);
  const entry = { email: record.email || '', name: record.displayName || undefined, at: Date.now() };
  userCache.set(uid, entry);
  return entry;
}

function chunk(id: string, model: string, content: string | null, finish: 'stop' | null): string {
  const delta = content === null ? {} : { content };
  const payload = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(model: string, produce: (write: (text: string) => void) => Promise<void>): Response {
  const encoder = new TextEncoder();
  const id = `chatcmpl-${Date.now().toString(36)}`;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (text: string): void => {
        if (text) controller.enqueue(encoder.encode(chunk(id, model, text, null)));
      };
      try {
        await produce(write);
      } catch (e) {
        console.error('[api/agent/llm] turn failed', e);
        write('Sorry, something went wrong on my side.');
      }
      controller.enqueue(encoder.encode(chunk(id, model, null, 'stop')));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' },
  });
}

function jsonResponse(model: string, text: string): Response {
  return Response.json({
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  });
}

const APOLOGY = 'Sorry, something went wrong on my side. Nothing was changed — try that again.';

function reply(model: string, wantsStream: boolean, text: string): Response {
  return wantsStream ? streamResponse(model, async (write) => write(text)) : jsonResponse(model, text);
}

/**
 * Streams only the brain's spoken text; UI events go to Firestore for the screen.
 * Catches EVERYTHING after identity is known: a failure is recorded in
 * users/{uid}/diagnostics/errors, surfaced as an `error` event on the session,
 * and the agent still speaks an apology before [DONE] (never a mute 500).
 */
export async function handleCustomLlm(req: NextRequest): Promise<Response> {
  let identity: Identity | null = null;
  let text: string | null = null;
  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const model = typeof body.model === 'string' ? body.model : 'flomail-brain';
  const wantsStream = body.stream !== false;
  try {
    requireCustomLlmSecret(req);
    identity = identityFrom(req, body);
    text = lastUserText(parseMessages(body.messages));
    if (!text) return reply(model, wantsStream, 'How can I help?');
    // "..." / lone punctuation from the ASR: do not run the loop, do not write history.
    if (!isMeaningfulUtterance(text)) return reply(model, wantsStream, DIDNT_CATCH_THAT);

    const { uid, sessionId, tz, modelId } = identity;
    const user = await lookupUser(uid);
    const sink = new FirestoreSink(uid, sessionId);
    const run = (onText?: (delta: string) => void) =>
      runTurn({ uid, userEmail: user.email, userName: user.name, mode: 'voice', sessionId, userText: text as string, tz, modelId, sink, signal: req.signal, onSpokenDelta: onText });

    if (!wantsStream) return jsonResponse(model, (await run()).spokenText || FALLBACK_SPOKEN);
    return streamResponse(model, async (write) => {
      let streamed = false;
      try {
        const result = await run((delta) => {
          streamed = true;
          write(delta); // flushed straight into the response stream — no buffering
        });
        // Nothing reached ElevenLabs (tools only, or the turn failed before any text): never leave the agent mute.
        if (!streamed) write(result.spokenText || FALLBACK_SPOKEN);
      } catch (e) {
        await recordAgentError(uid, { where: 'llm-route', error: e, sessionId, turnText: text ?? undefined });
        sink.emit({ type: 'error', text: `Voice turn failed: ${e instanceof Error ? e.message : String(e)}` });
        sink.emit({ type: 'turn_done' });
        await sink.flush().catch(() => undefined);
        if (!streamed) write(APOLOGY);
      }
    });
  } catch (e) {
    if (e instanceof HttpError) return errorResponse(e);
    if (identity) {
      await recordAgentError(identity.uid, { where: 'llm-route', error: e, sessionId: identity.sessionId, turnText: text ?? undefined });
      return reply(model, wantsStream, APOLOGY);
    }
    return errorResponse(e);
  }
}
