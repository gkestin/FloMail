import { NextRequest, NextResponse } from 'next/server';
import { buildAgentConfig } from '@/lib/voice-agent';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';
import { normalizeVoiceId, clampSpeed, ELEVENLABS_SPEED_MIN, ELEVENLABS_SPEED_MAX } from '@/lib/voices';

const ELEVENLABS_API_URL = 'https://api.elevenlabs.io/v1';

// Cache the agent ID in memory (persists across requests in the same server instance)
let cachedAgentId: string | null = null;
let cachedAgentModel: string | null = null;
let cachedAgentVoice: string | null = null;
let cachedAgentSpeed: number | null = null;
let agentCreatedAt: number = 0;
const AGENT_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

interface VoiceRouteBody {
  action?: 'get_agent' | 'get_signed_url';
  voiceId?: string;
  llmModel?: string;
  speed?: number;
  forceNew?: boolean;
}

/**
 * POST /api/voice/elevenlabs  (auth: Firebase ID token)
 *
 * Creates or returns a cached ElevenLabs agent for FloMail voice mode.
 * Also can generate a signed URL for private agent sessions.
 *
 * Body: { action: 'get_agent' | 'get_signed_url', voiceId?, llmModel?, speed?, forceNew? }
 * Returns: { agentId } or { signedUrl }
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      throw new HttpError(500, 'ElevenLabs API key not configured. Add ELEVENLABS_API_KEY to your environment variables.');
    }

    const body = (await request.json().catch(() => ({}))) as VoiceRouteBody;
    const { action = 'get_agent', llmModel, forceNew } = body;
    const voiceId = normalizeVoiceId(body.voiceId);
    const speed = clampSpeed(body.speed, ELEVENLABS_SPEED_MIN, ELEVENLABS_SPEED_MAX);

    if (action === 'get_agent') {
      // Check for a pre-configured agent ID in env
      const envAgentId = process.env.ELEVENLABS_AGENT_ID;
      if (envAgentId) {
        return NextResponse.json({ agentId: envAgentId });
      }

      // Check cache (skip if forceNew requested or model/voice/speed changed)
      const modelChanged = !!llmModel && !!cachedAgentModel && llmModel !== cachedAgentModel;
      const voiceChanged = !!cachedAgentVoice && voiceId !== cachedAgentVoice;
      const speedChanged = cachedAgentSpeed !== null && Math.abs(speed - cachedAgentSpeed) > 0.001;
      if (!forceNew && !modelChanged && !voiceChanged && !speedChanged && cachedAgentId && Date.now() - agentCreatedAt < AGENT_CACHE_TTL) {
        return NextResponse.json({ agentId: cachedAgentId });
      }

      // Create a new agent with tool definitions
      const config = buildAgentConfig({ voiceId, llmModel, speed });
      const toolCount = (config.conversation_config.agent.prompt as { tools?: unknown[] }).tools?.length || 0;
      console.log('[Voice] Creating agent with', toolCount, 'tools');

      const response = await fetch(`${ELEVENLABS_API_URL}/convai/agents/create`, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(config),
      });

      if (!response.ok) {
        const errorData = await response.text();
        console.error('[Voice] ElevenLabs agent creation failed:', response.status, errorData);
        return NextResponse.json(
          { error: `Failed to create voice agent: ${response.statusText}. Details: ${errorData}` },
          { status: response.status }
        );
      }

      const data = (await response.json()) as { agent_id: string };
      cachedAgentId = data.agent_id;
      cachedAgentModel = llmModel || null;
      cachedAgentVoice = voiceId;
      cachedAgentSpeed = speed;
      agentCreatedAt = Date.now();

      console.log('[Voice] Created ElevenLabs agent:', cachedAgentId);
      return NextResponse.json({ agentId: cachedAgentId });
    }

    if (action === 'get_signed_url') {
      // Get agent ID first
      const agentId = process.env.ELEVENLABS_AGENT_ID || cachedAgentId;
      if (!agentId) {
        throw new HttpError(400, 'No agent ID available. Create an agent first.');
      }

      // Request a signed URL for private sessions
      const response = await fetch(
        `${ELEVENLABS_API_URL}/convai/conversation/get_signed_url?agent_id=${encodeURIComponent(agentId)}`,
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

      const data = (await response.json()) as { signed_url: string };
      return NextResponse.json({ signedUrl: data.signed_url });
    }

    throw new HttpError(400, 'Invalid action');
  } catch (error) {
    console.error('[Voice] API error:', error);
    return errorResponse(error);
  }
}
