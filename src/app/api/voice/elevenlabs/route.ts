import { NextRequest, NextResponse } from 'next/server';
import { buildAgentConfig } from '@/lib/voice-agent';
import { mintVoiceToken } from '@/lib/agent/voice-token';
import { isValidSessionId } from '@/lib/agent/session';
import { errorResponse, requireUser } from '@/lib/server/auth';
import { normalizeVoiceId, clampSpeed, ELEVENLABS_SPEED_MIN, ELEVENLABS_SPEED_MAX } from '@/lib/voices';

const ELEVENLABS_API_URL = 'https://api.elevenlabs.io/v1';

// Cache the agent ID in memory (persists across requests in the same server instance)
let cachedAgentId: string | null = null;
let cachedAgentModel: string | null = null;
let cachedAgentVoice: string | null = null;
let cachedAgentSpeed: number | null = null;
let agentCreatedAt: number = 0;
const AGENT_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

// v2 ("one brain") agent cache — separate from v1 because the config differs
let cachedV2AgentId: string | null = null;
let cachedV2Voice: string | null = null;
let cachedV2Speed: number | null = null;
let cachedV2Version: number | null = null;
/** Bump when buildAgentConfigV2 changes so warm instances recreate the agent. */
const V2_CONFIG_VERSION = 3; // 3: turn_eagerness normal
let v2AgentCreatedAt = 0;

interface V2Env {
  customLlmUrl: string;
  secret: string;
}

function v2Env(): V2Env | { error: string } {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  const secret = process.env.ELEVENLABS_CUSTOM_LLM_SECRET;
  if (!base) return { error: 'PUBLIC_BASE_URL is not configured (needed for the v2 custom LLM URL).' };
  if (!secret) return { error: 'ELEVENLABS_CUSTOM_LLM_SECRET is not configured.' };
  return { customLlmUrl: `${base}/api/agent/llm`, secret };
}

async function createAgent(apiKey: string, config: ReturnType<typeof buildAgentConfig>): Promise<string> {
  const response = await fetch(`${ELEVENLABS_API_URL}/convai/agents/create`, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  if (!response.ok) {
    const errorData = await response.text();
    console.error('[Voice] ElevenLabs agent creation failed:', response.status, errorData);
    throw new Error(`Failed to create voice agent: ${response.statusText}. Details: ${errorData}`);
  }
  const data = (await response.json()) as { agent_id: string };
  return data.agent_id;
}

/**
 * v2: returns the custom-LLM agent (created once per voice, cached 24 h, or
 * ELEVENLABS_AGENT_ID_V2 when pre-configured) plus a signed session token the
 * client must pass to ElevenLabs as customLlmExtraBody.sessionToken.
 */
async function getAgentV2(user: { uid: string }, apiKey: string, body: { voiceId?: string; speed?: number; sessionId?: unknown; forceNew?: boolean }) {
  if (!isValidSessionId(body.sessionId)) return NextResponse.json({ error: 'sessionId (voice:{uuid}) is required' }, { status: 400 });
  const env = v2Env();
  if ('error' in env) return NextResponse.json({ error: env.error }, { status: 500 });

  let agentId = process.env.ELEVENLABS_AGENT_ID_V2 || null;
  const voiceChanged = body.voiceId && cachedV2Voice && body.voiceId !== cachedV2Voice;
  const speedChanged = typeof body.speed === 'number' && cachedV2Speed !== null && body.speed !== cachedV2Speed;
  const versionChanged = cachedV2Version !== null && cachedV2Version !== V2_CONFIG_VERSION;
  if (!agentId && !body.forceNew && !voiceChanged && !speedChanged && !versionChanged && cachedV2AgentId && Date.now() - v2AgentCreatedAt < AGENT_CACHE_TTL) {
    agentId = cachedV2AgentId;
  }
  if (!agentId) {
    agentId = await createAgent(apiKey, buildAgentConfig({ voiceId: body.voiceId, speed: body.speed, v2: env }));
    cachedV2AgentId = agentId;
    cachedV2Voice = body.voiceId || null;
    cachedV2Speed = typeof body.speed === 'number' ? body.speed : null;
    cachedV2Version = V2_CONFIG_VERSION;
    v2AgentCreatedAt = Date.now();
    console.log('[Voice] Created ElevenLabs v2 agent:', agentId);
  }
  return NextResponse.json({ agentId, sessionToken: mintVoiceToken(user.uid, body.sessionId), customLlmUrl: env.customLlmUrl });
}

/**
 * POST /api/voice/elevenlabs
 *
 * Creates or returns a cached ElevenLabs agent for FloMail voice mode.
 * Also can generate a signed URL for private agent sessions.
 *
 * Body: { action: 'get_agent' | 'get_signed_url', voiceId?, llmModel?, v2?, sessionId? }
 * Returns: { agentId } (v1) | { agentId, sessionToken } (v2) | { signedUrl }
 * v2 is selected by `v2: true` in the body or AGENT_V2=1 in the environment.
 */
export async function POST(request: NextRequest) {
  try {
    // Every action spends ElevenLabs quota: require a signed-in user.
    const user = await requireUser(request);
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: 'ElevenLabs API key not configured. Add ELEVENLABS_API_KEY to your environment variables.' },
        { status: 500 }
      );
    }

    const body = (await request.json().catch(() => ({}))) as {
      action?: 'get_agent' | 'get_signed_url';
      voiceId?: string;
      llmModel?: string;
      speed?: number;
      forceNew?: boolean;
      v2?: boolean;
      sessionId?: unknown;
    };
    const { action = 'get_agent', llmModel, forceNew, v2, sessionId } = body;
    const voiceId = normalizeVoiceId(body.voiceId);
    const speed = clampSpeed(body.speed, ELEVENLABS_SPEED_MIN, ELEVENLABS_SPEED_MAX);
    // The env flag only applies to callers that can run v2 (they pass a voice session id);
    // the v1 VoiceModeInterface sends none and must keep getting its v1 agent.
    const useV2 = v2 === true || (process.env.AGENT_V2 === '1' && isValidSessionId(sessionId));

    if (action === 'get_agent' && useV2) {
      return await getAgentV2(user, apiKey, { voiceId, speed, sessionId, forceNew });
    }

    if (action === 'get_agent') {
      // Check for a pre-configured agent ID in env
      const envAgentId = process.env.ELEVENLABS_AGENT_ID;
      if (envAgentId) {
        return NextResponse.json({ agentId: envAgentId });
      }

      // Check cache (skip if forceNew requested or model/voice changed)
      const modelChanged = llmModel && cachedAgentModel && llmModel !== cachedAgentModel;
      const voiceChanged = voiceId && cachedAgentVoice && voiceId !== cachedAgentVoice;
      const speedChanged = cachedAgentSpeed !== null && speed !== cachedAgentSpeed;
      if (!forceNew && !modelChanged && !voiceChanged && !speedChanged && cachedAgentId && Date.now() - agentCreatedAt < AGENT_CACHE_TTL) {
        return NextResponse.json({ agentId: cachedAgentId });
      }

      // Create a new agent with tool definitions
      const config = buildAgentConfig({ voiceId, llmModel, speed });
      console.log('[Voice] Creating agent with', config.conversation_config.agent.prompt.tools?.length || 0, 'tools');

      cachedAgentId = await createAgent(apiKey, config);
      cachedAgentModel = llmModel || null;
      cachedAgentVoice = voiceId || null;
      cachedAgentSpeed = speed;
      agentCreatedAt = Date.now();

      console.log('[Voice] Created ElevenLabs agent:', cachedAgentId);
      return NextResponse.json({ agentId: cachedAgentId });
    }

    if (action === 'get_signed_url') {
      // Get agent ID first
      const agentId = (useV2 ? process.env.ELEVENLABS_AGENT_ID_V2 || cachedV2AgentId : process.env.ELEVENLABS_AGENT_ID || cachedAgentId);
      if (!agentId) {
        return NextResponse.json(
          { error: 'No agent ID available. Create an agent first.' },
          { status: 400 }
        );
      }

      // Request a signed URL for private sessions
      const response = await fetch(
        `${ELEVENLABS_API_URL}/convai/conversation/get_signed_url?agent_id=${agentId}`,
        {
          method: 'GET',
          headers: {
            'xi-api-key': apiKey,
          },
        }
      );

      if (!response.ok) {
        const errorData = await response.text();
        console.error('[Voice] Failed to get signed URL:', response.status, errorData);
        return NextResponse.json(
          { error: 'Failed to get signed URL' },
          { status: response.status }
        );
      }

      const data = await response.json();
      return NextResponse.json({ signedUrl: data.signed_url });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error) {
    if ((error as { name?: string })?.name === 'HttpError') return errorResponse(error);
    console.error('[Voice] API error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
