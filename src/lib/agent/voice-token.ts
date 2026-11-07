/**
 * Binds an ElevenLabs voice session to a FloMail user. The web app (already
 * authenticated with Firebase) asks /api/voice/elevenlabs for the agent and
 * receives a `sessionToken` that it passes to ElevenLabs as custom LLM extra
 * body; /api/agent/llm verifies it so nobody can run the brain as another uid
 * just by starting an ElevenLabs session with a forged `uid`.
 */
import 'server-only';
import { createHmac, timingSafeEqual } from 'crypto';

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.ELEVENLABS_CUSTOM_LLM_SECRET;
  if (!s) throw new Error('ELEVENLABS_CUSTOM_LLM_SECRET is not configured');
  return s;
}

function sign(uid: string, sessionId: string, exp: number): string {
  return createHmac('sha256', secret()).update(`${uid}\n${sessionId}\n${exp}`).digest('hex');
}

export function mintVoiceToken(uid: string, sessionId: string, now: number = Date.now()): string {
  const exp = now + TOKEN_TTL_MS;
  return `${exp}.${sign(uid, sessionId, exp)}`;
}

export function verifyVoiceToken(uid: string, sessionId: string, token: unknown, now: number = Date.now()): boolean {
  if (typeof token !== 'string') return false;
  const [expStr, sig] = token.split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < now || !sig) return false;
  const expected = sign(uid, sessionId, exp);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
