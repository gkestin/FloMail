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
import { asRecord, parseTz, readJson } from './http';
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
  return { uid, sessionId, tz };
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

/** Streams only the brain's spoken text; UI events go to Firestore for the screen. */
export async function handleCustomLlm(req: NextRequest): Promise<Response> {
  try {
    requireCustomLlmSecret(req);
    const body = await readJson(req);
    const identity = identityFrom(req, body);
    const model = typeof body.model === 'string' ? body.model : 'flomail-brain';
    const text = lastUserText(parseMessages(body.messages));
    const wantsStream = body.stream !== false;
    if (!text) return wantsStream ? streamResponse(model, async (write) => write('How can I help?')) : jsonResponse(model, 'How can I help?');

    const user = await lookupUser(identity.uid);
    const run = (onText?: (delta: string) => void) =>
      runTurn({
        uid: identity.uid,
        userEmail: user.email,
        userName: user.name,
        mode: 'voice',
        sessionId: identity.sessionId,
        userText: text,
        tz: identity.tz,
        sink: new FirestoreSink(identity.uid, identity.sessionId),
        signal: req.signal,
        onSpokenDelta: onText,
      });

    if (!wantsStream) return jsonResponse(model, (await run()).spokenText || FALLBACK_SPOKEN);
    return streamResponse(model, async (write) => {
      let streamed = false;
      const result = await run((delta) => {
        streamed = true;
        write(delta);
      });
      // Nothing reached ElevenLabs (turn failed before any text, or tools only): never leave the agent mute.
      if (!streamed) write(result.spokenText || FALLBACK_SPOKEN);
    });
  } catch (e) {
    return errorResponse(e);
  }
}
