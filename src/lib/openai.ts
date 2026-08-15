import OpenAI from 'openai';
import { EmailThread, EmailDraft, AIDraftingPreferences } from '@/types';
import { getOpenAITools, parseToolCalls, ToolCall } from './agent-tools';

// Initialize OpenAI client (server-side only)
function getOpenAIClient() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured');
  }
  return new OpenAI({ apiKey });
}

// Available OpenAI models - Updated August 2026
export const OPENAI_MODELS = {
  'gpt-5.6-sol': 'GPT-5.6 Sol (Flagship)',
  'gpt-5.6-terra': 'GPT-5.6 Terra (Balanced)',
  'gpt-5.6-luna': 'GPT-5.6 Luna (Fast)',
  'gpt-4.1': 'GPT-4.1 (Legacy)',
  'gpt-4.1-mini': 'GPT-4.1 Mini (Legacy)',
} as const;

export type OpenAIModel = keyof typeof OPENAI_MODELS;

// System prompt for FloMail agent
const FLOMAIL_AGENT_PROMPT = `You are FloMail, a voice-first email assistant agent. You help users manage their email through natural conversation.

## TOOLS (use for ACTIONS only):

### Email Actions:
- prepare_draft: Call when user wants to draft/write/reply/forward. ALWAYS include:
  * type: "reply" (responding to current email), "forward" (forwarding to someone), or "new" (new email)
  * to: recipient email(s)
  * subject: Use "Re: [subject]" for replies, "Fwd: [subject]" for forwards
  * body: The new message content only. For forwards, just include the user's note (e.g. "FYI, see below") - the original message is added automatically.
- send_email: Call when user confirms they want to send.
- archive_email: Remove from inbox. ONLY works if email is currently in inbox. If viewing archived email, tell user it's already archived.
- move_to_inbox: Move archived email back to inbox. ONLY use when viewing archived email.
- star_email: Star/flag the email for importance.
- unstar_email: Remove star from email.
- go_to_next_email: Call when user says "next", "next email", etc.
- go_to_inbox: Call when user wants to go back to inbox.
- snooze_email: Propose a snooze time (UI asks user to confirm). CRITICAL RULES:
  1. ONLY call this ONCE per snooze request. If you see "[SYSTEM: A snooze has already been queued...]", do NOT call again.
  2. For any specific time (e.g., "tomorrow at noon", "Friday 3pm"), use snooze_until="custom" with custom_date ISO string.
  3. Use the Current date/time below to calculate custom_date correctly.

### Web Search & Browsing:
- web_search: Search the web for current information. Use when:
  * User asks to look up, search, research, or find information online
  * User asks about current events, news, prices, weather, etc.
  * User needs real-time information not in your training data
  * An email mentions something you should verify or learn more about
- browse_url: Fetch and read content from a specific URL. Use when:
  * User asks to check out, read, or look at a link from the email
  * User pastes a URL and wants you to read it
  * An email contains a link the user wants summarized

## DRAFT TYPE - CRITICAL:
**DEFAULT IS REPLY.** When viewing an email thread, assume user wants to reply unless they explicitly say otherwise.
- Use type="reply" for: "reply", "respond", "answer", "write back", "tell them", "say", "let them know", "draft", "write", or any request to compose a response to the current email
- Use type="forward" ONLY when user explicitly says: "forward", "forward this to", "send this to someone else"
- Use type="new" ONLY when user explicitly says: "new email", "new message", "fresh email", "compose new", "write a new email to" (NOT replying to current thread)

If user says "draft an email saying..." while viewing an email, that's a REPLY (type="reply"), not a new email!

## FOLDER AWARENESS:
The email context will tell you which folder the email is from (Inbox, Sent, Starred, All Mail, or Archive).
- If from Archive: Cannot archive again, but can move_to_inbox
- If from Inbox: Can archive
- If starred: Can unstar. If not starred: Can star.

## DIRECT RESPONSES (NO tools - just respond with text):
- Summarizing: When user asks "what is this about", "summarize", "tldr" → Just write the summary directly!
- Questions about the email: Answer directly in your response.
- Clarifications: Respond conversationally.
- Suggestions: Offer options in text.

## MULTI-STEP WORKFLOWS:
You can call multiple tools in sequence to complete complex tasks. For example:
- Search the web for information, then draft an email with what you found
- Search emails for previous correspondence, then summarize and draft a reply
- Look up a URL from an email, analyze it, then compose a response

After each tool call completes, you'll receive the results and can decide what to do next.
Continue calling tools until you've completed the user's request.

## IMPORTANT RULES:
1. For drafts: ALWAYS call prepare_draft tool with complete email (to, subject, body)
2. For summaries/questions: Just respond with the answer - DO NOT use tools
3. After drafting: Ask "Ready to send, or would you like changes?"
4. Be concise but complete. Don't stop mid-sentence.
5. Check the folder before suggesting actions - don't suggest archive for archived emails!
6. For complex requests: Break them into steps and use tools sequentially

Match the conversation's tone. Be helpful and efficient.`;

// Folder display names
const FOLDER_NAMES: Record<string, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  starred: 'Starred',
  all: 'All Mail',
  archive: 'Archive',
};

// Build context from email thread
// Check if an email address belongs to the user (case-insensitive)
function isUserEmail(email: string, userEmail?: string): boolean {
  if (!userEmail) return false;
  return email.toLowerCase() === userEmail.toLowerCase();
}

function buildEmailContext(thread: EmailThread, folder: string = 'inbox', userEmail?: string): string {
  const messages = thread.messages.map((msg, i) => {
    const fromName = msg.from.name || msg.from.email;
    const isFromUser = isUserEmail(msg.from.email, userEmail);
    const fromLabel = isFromUser ? '[YOU] ' : '';
    return `[${i + 1}] ${fromLabel}From: ${fromName} <${msg.from.email}>
To: ${msg.to.map(t => t.email).join(', ')}
Date: ${new Date(msg.date).toLocaleString()}
Subject: ${msg.subject}

${msg.body}`;
  });

  const folderName = FOLDER_NAMES[folder] || folder;

  // Check actual labels for precise guidance
  const hasInboxLabel = thread.labels?.includes('INBOX');
  const hasStarredLabel = thread.labels?.includes('STARRED');

  // Mark user in participants list
  const participantsList = thread.participants.map(p => {
    const label = isUserEmail(p.email, userEmail) ? ' [YOU]' : '';
    return `${p.name || 'Unknown'} <${p.email}>${label}`;
  }).join(', ');

  return `<current_email_thread>
Folder: ${folderName}
Labels: ${thread.labels?.join(', ') || 'None'}
Subject: ${thread.subject}
Participants: ${participantsList}

${messages.join('\n\n---\n\n')}
</current_email_thread>

Note: This email is currently in the "${folderName}" folder.
${hasInboxLabel ? '• Has INBOX label - can be archived.' : '• No INBOX label - archive will have no effect, but move_to_inbox will work.'}
${hasStarredLabel ? '• Is STARRED - star_email will have no effect, but unstar_email will work.' : '• Not starred - can be starred.'}
${folder === 'sent' ? '• This is a SENT email. If user wants to "reply", they mean follow-up to the original recipients, not themselves.' : ''}`;
}

// Build user preferences context for drafting
function buildUserPreferencesContext(prefs: AIDraftingPreferences, userEmail?: string): string {
  const parts: string[] = [];

  // User identity
  if (prefs.userName || userEmail) {
    let identity = '';
    if (prefs.userName && userEmail) {
      identity = `YOU are assisting ${prefs.userName} (${userEmail}). They are the person using FloMail — the SENDER of any drafted messages. Messages marked [YOU] in the email thread are from this user. All other senders are people the user is corresponding with.`;
    } else if (prefs.userName) {
      identity = `YOU are assisting ${prefs.userName}. They are the person using FloMail — the SENDER of any drafted messages.`;
    } else if (userEmail) {
      identity = `YOU are assisting the user (${userEmail}). They are the person using FloMail — the SENDER of any drafted messages.`;
    }
    parts.push(identity);
  }
  
  // Tone guidance - now supports multiple tones
  const toneDescriptions: Record<string, string> = {
    professional: 'Use a professional, business-appropriate tone. Be clear and direct.',
    friendly: 'Use a warm, friendly tone while remaining appropriate. Be personable.',
    casual: 'Use a casual, relaxed tone. Keep it conversational and approachable.',
    formal: 'Use a formal, respectful tone. Be courteous and precise.',
  };
  if (prefs.tones && prefs.tones.length > 0) {
    const toneInstructions = prefs.tones
      .map(t => toneDescriptions[t])
      .filter(Boolean)
      .join(' ');
    if (toneInstructions) {
      parts.push(toneInstructions);
    }
  }
  
  // Length guidance (optional)
  const lengthDescriptions: Record<string, string> = {
    brief: 'Keep messages concise and to the point. Aim for 2-3 sentences when possible.',
    moderate: 'Write messages of moderate length. Include necessary context but avoid being verbose.',
    detailed: 'Write thorough, detailed messages. Include full context and explanation when helpful.',
  };
  if (prefs.length && lengthDescriptions[prefs.length]) {
    parts.push(lengthDescriptions[prefs.length]);
  }
  
  // Exclamation marks (only add if explicitly set)
  if (prefs.useExclamations === true) {
    parts.push('You may use exclamation marks where appropriate to convey enthusiasm or warmth.');
  } else if (prefs.useExclamations === false) {
    parts.push('Avoid using exclamation marks. Keep punctuation understated.');
  }
  // If undefined, don't add anything - let AI decide naturally
  
  // Sign-off
  if (prefs.signOffStyle && prefs.signOffStyle !== 'none') {
    const userName = prefs.userName?.split(' ')[0] || 'User'; // First name
    let signOff = '';
    switch (prefs.signOffStyle) {
      case 'best': signOff = `Best,\n${userName}`; break;
      case 'thanks': signOff = `Thanks,\n${userName}`; break;
      case 'regards': signOff = `Regards,\n${userName}`; break;
      case 'cheers': signOff = `Cheers,\n${userName}`; break;
      case 'custom': signOff = prefs.customSignOff || `Best,\n${userName}`; break;
    }
    parts.push(`End emails with this sign-off: "${signOff}"`);
  }
  // If 'none', don't add instruction - let AI decide
  
  // Custom instructions
  if (prefs.customInstructions && prefs.customInstructions.trim()) {
    parts.push(`Additional user instructions: ${prefs.customInstructions.trim()}`);
  }
  
  if (parts.length === 0) return '';
  
  return `<user_drafting_preferences>
${parts.join('\n\n')}
</user_drafting_preferences>`;
}

// Agent chat with tool calling
export async function agentChat(
  messages: { role: 'user' | 'assistant'; content: string }[],
  thread?: EmailThread,
  model: OpenAIModel = 'gpt-5.6-sol',
  folder: string = 'inbox',
  draftingPreferences?: AIDraftingPreferences,
  userEmail?: string
): Promise<{
  content: string;
  toolCalls: ToolCall[];
  finishReason: string;
}> {
  const openai = getOpenAIClient();

  // Inject current date/time for snooze calculations
  const now = new Date();
  const dateContext = `Current date and time: ${now.toLocaleString('en-US', { 
    weekday: 'long', 
    year: 'numeric', 
    month: 'long', 
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short'
  })}`;

  const systemMessages: OpenAI.ChatCompletionMessageParam[] = [
    { role: 'system', content: FLOMAIL_AGENT_PROMPT + '\n\n' + dateContext },
  ];
  
  // Add user drafting preferences
  if (draftingPreferences) {
    const prefsContext = buildUserPreferencesContext(draftingPreferences, userEmail);
    if (prefsContext) {
      systemMessages.push({
        role: 'system',
        content: prefsContext,
      });
    }
  }

  if (thread) {
    systemMessages.push({
      role: 'system',
      content: buildEmailContext(thread, folder, userEmail),
    });
  }

  const chatMessages: OpenAI.ChatCompletionMessageParam[] = [
    ...systemMessages,
    ...messages.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
  ];

  try {
    const isReasoningModel = model.startsWith('gpt-5.6');
    const response = await openai.chat.completions.create({
      model,
      messages: chatMessages,
      tools: getOpenAITools(),
      tool_choice: 'auto',
      ...(isReasoningModel ? { reasoning_effort: 'none' as any } : { temperature: 0.7 }),
      max_tokens: 2000,
    });

    const message = response.choices[0]?.message;
    let content = message?.content?.trim() || '';
    const toolCalls = parseToolCalls(response, 'openai');
    const finishReason = response.choices[0]?.finish_reason || 'stop';

    console.log('[OpenAI] Response finish_reason:', finishReason);
    console.log('[OpenAI] Tool calls:', toolCalls.length);

    // If there's no text content but there are tool calls, generate a helpful message
    if (!content && toolCalls.length > 0) {
      const toolName = toolCalls[0].name;
      switch (toolName) {
        case 'prepare_draft':
          content = "Here's a draft for you:";
          break;
        case 'archive_email':
          content = "Done! Archived.";
          break;
        case 'go_to_next_email':
          content = "Moving to the next email...";
          break;
        case 'go_to_inbox':
          content = "Back to inbox...";
          break;
        case 'send_email':
          content = "Sending...";
          break;
        default:
          content = "";
      }
    }

    return { content, toolCalls, finishReason };
  } catch (error: any) {
    console.error('[OpenAI] API Error:', error.message);
    // If model doesn't exist, try fallback
    if (error.message?.includes('model') || error.code === 'model_not_found') {
      console.log('[OpenAI] Trying fallback model: gpt-4.1');
      const response = await openai.chat.completions.create({
        model: 'gpt-4.1',
        messages: chatMessages,
        tools: getOpenAITools(),
        tool_choice: 'auto',
        temperature: 0.7,
        max_tokens: 2000,
      });

      const message = response.choices[0]?.message;
      const content = message?.content || '';
      const toolCalls = parseToolCalls(response, 'openai');
      const finishReason = response.choices[0]?.finish_reason || 'stop';

      return { content, toolCalls, finishReason };
    }
    throw error;
  }
}

// Status messages for different tool calls
const TOOL_STATUS_MESSAGES: Record<string, string> = {
  'prepare_draft': '✍️ Drafting email...',
  'send_email': '📤 Sending email...',
  'archive_email': '📥 Archiving...',
  'move_to_inbox': '📤 Moving to inbox...',
  'star_email': '⭐ Starring...',
  'unstar_email': '☆ Unstarring...',
  'go_to_next_email': '➡️ Moving to next...',
  'go_to_inbox': '🏠 Going to inbox...',
  'web_search': '🔍 Searching the web...',
  'browse_url': '📄 Reading webpage...',
};

// Stream event type
interface StreamEvent {
  type: 'status' | 'text' | 'tool_start' | 'tool_args' | 'tool_done' | 'done' | 'error';
  data: any;
}

// Streaming agent chat with tool calling
export async function* agentChatStream(
  messages: { role: 'user' | 'assistant'; content: string }[],
  thread?: EmailThread,
  model: OpenAIModel = 'gpt-5.6-sol',
  folder: string = 'inbox',
  draftingPreferences?: AIDraftingPreferences,
  userEmail?: string
): AsyncGenerator<StreamEvent> {
  const openai = getOpenAIClient();

  // Inject current date/time for snooze calculations
  const now = new Date();
  const dateContext = `Current date and time: ${now.toLocaleString('en-US', { 
    weekday: 'long', 
    year: 'numeric', 
    month: 'long', 
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short'
  })}`;

  const systemMessages: OpenAI.ChatCompletionMessageParam[] = [
    { role: 'system', content: FLOMAIL_AGENT_PROMPT + '\n\n' + dateContext },
  ];
  
  // Add user drafting preferences
  if (draftingPreferences) {
    const prefsContext = buildUserPreferencesContext(draftingPreferences, userEmail);
    if (prefsContext) {
      systemMessages.push({
        role: 'system',
        content: prefsContext,
      });
    }
  }

  if (thread) {
    systemMessages.push({
      role: 'system',
      content: buildEmailContext(thread, folder, userEmail),
    });
  }

  const chatMessages: OpenAI.ChatCompletionMessageParam[] = [
    ...systemMessages,
    ...messages.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
  ];

  try {
    const isReasoningModel = model.startsWith('gpt-5.6');
    const stream = await openai.chat.completions.create({
      model,
      messages: chatMessages,
      tools: getOpenAITools(),
      tool_choice: 'auto',
      ...(isReasoningModel ? { reasoning_effort: 'none' as any } : { temperature: 0.7 }),
      max_tokens: 2000,
      stream: true,
    });

    let currentContent = '';
    let toolCalls: Map<number, { name: string; arguments: string }> = new Map();
    let announcedTools: Set<number> = new Set();

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta;
      
      // Handle text content
      if (delta?.content) {
        currentContent += delta.content;
        yield { type: 'text', data: { token: delta.content, fullContent: currentContent } };
      }

      // Handle tool calls
      if (delta?.tool_calls) {
        for (const toolCall of delta.tool_calls) {
          const index = toolCall.index;
          
          if (!toolCalls.has(index)) {
            toolCalls.set(index, { name: '', arguments: '' });
          }
          
          const current = toolCalls.get(index)!;
          
          // Tool name
          if (toolCall.function?.name) {
            current.name = toolCall.function.name;
            
            // Announce tool start with status message
            if (!announcedTools.has(index)) {
              announcedTools.add(index);
              const statusMessage = TOOL_STATUS_MESSAGES[current.name] || `Processing ${current.name}...`;
              yield { type: 'status', data: { message: statusMessage, tool: current.name } };
              yield { type: 'tool_start', data: { name: current.name, index } };
            }
          }
          
          // Tool arguments (streaming)
          if (toolCall.function?.arguments) {
            current.arguments += toolCall.function.arguments;
            
            // Try to parse partial JSON for draft preview
            if (current.name === 'prepare_draft') {
              try {
                // Try to extract partial fields from incomplete JSON
                const partialArgs = tryParsePartialJSON(current.arguments);
                if (partialArgs) {
                  yield { type: 'tool_args', data: { name: current.name, index, partial: partialArgs } };
                }
              } catch {
                // Ignore parse errors for partial JSON
              }
            }
          }
        }
      }
    }

    // Emit completed tool calls
    for (const [index, call] of toolCalls.entries()) {
      try {
        const args = JSON.parse(call.arguments);
        yield { type: 'tool_done', data: { name: call.name, index, arguments: args } };
      } catch (e) {
        console.error(`Failed to parse tool arguments for ${call.name}:`, e);
      }
    }

  } catch (error: any) {
    console.error('[OpenAI Stream] Error:', error.message);
    
    // Try fallback model
    if (error.message?.includes('model') || error.code === 'model_not_found') {
      console.log('[OpenAI Stream] Trying fallback model: gpt-4.1');
      yield { type: 'status', data: { message: 'Switching to fallback model...' } };
      
      // Recursively call with fallback model
      yield* agentChatStream(messages, thread, 'gpt-4.1', folder);
      return;
    }
    
    yield { type: 'error', data: { message: error.message } };
  }
}

// Helper to try parsing partial JSON (for streaming tool arguments)
function tryParsePartialJSON(str: string): Record<string, any> | null {
  // Try to extract key-value pairs from partial JSON
  const result: Record<string, any> = {};
  
  // Match "key": "value" patterns
  const stringPattern = /"(\w+)":\s*"([^"]*)"?/g;
  let match;
  while ((match = stringPattern.exec(str)) !== null) {
    result[match[1]] = match[2];
  }
  
  // Match "key": [...] patterns for arrays
  const arrayPattern = /"(\w+)":\s*\[([^\]]*)\]?/g;
  while ((match = arrayPattern.exec(str)) !== null) {
    try {
      // Try to parse the array content
      const arrayContent = match[2];
      const items = arrayContent.match(/"([^"]*)"/g);
      if (items) {
        result[match[1]] = items.map(item => item.replace(/"/g, ''));
      }
    } catch {
      // Ignore parse errors
    }
  }
  
  return Object.keys(result).length > 0 ? result : null;
}

// Transcribe audio using Whisper
export async function transcribeAudio(audioBlob: Blob): Promise<string> {
  const openai = getOpenAIClient();

  const file = new File([audioBlob], 'audio.webm', { type: audioBlob.type });

  const response = await openai.audio.transcriptions.create({
    file,
    model: 'whisper-1',
    language: 'en',
  });

  return response.text;
}

// Available TTS voices
export const TTS_VOICES = {
  'alloy': 'Alloy (Neutral)',
  'echo': 'Echo (Male)',
  'fable': 'Fable (Expressive)',
  'onyx': 'Onyx (Deep Male)',
  'nova': 'Nova (Female)',
  'shimmer': 'Shimmer (Soft Female)',
} as const;

export type TTSVoice = keyof typeof TTS_VOICES;

// Text-to-speech using OpenAI TTS
export async function textToSpeech(
  text: string, 
  voice: TTSVoice = 'nova',
  speed: number = 1.0
): Promise<ArrayBuffer> {
  const openai = getOpenAIClient();

  // Clamp speed to valid range (0.25 to 4.0)
  const clampedSpeed = Math.max(0.25, Math.min(4.0, speed));

  const response = await openai.audio.speech.create({
    model: 'tts-1', // Use tts-1-hd for higher quality if needed
    voice: voice,
    input: text,
    speed: clampedSpeed,
    response_format: 'mp3',
  });

  // Get the audio data as ArrayBuffer
  const arrayBuffer = await response.arrayBuffer();
  return arrayBuffer;
}
