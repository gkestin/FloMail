/**
 * set_voice_preference (docs/VOICE-V3.md §9.7): the user says how the agent
 * should talk ("don't say the title", "be briefer", "stop saying next") and it
 * sticks — saved to users/{uid}/settings/voiceStyle, applied at once to this
 * turn's canned lines (ctx.voiceStyle), read by the voice prompt from the next
 * turn on. The screen shows "Saved: … · Edit" (`preference_saved`).
 */
import { DEFAULT_VOICE_STYLE, type AgentTool, type VoiceStyle } from '../types';
import { loadVoiceStyle, saveVoiceStyle } from '../context';
import { applyPreference, preferenceLabel, type PreferenceChange } from '../voice-style';
import { errorText, fail, stringArg } from './helpers';

const CONFIRMATIONS = ['auto', 'silent', 'short', 'named'] as const;
const INTROS = ['auto', 'short', 'full'] as const;

function pick<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return allowed.find((a) => a === value);
}

export const setVoicePreferenceTool: AgentTool = {
  name: 'set_voice_preference',
  description:
    'Save a standing preference about how you talk, whenever the user states one ("don\'t say the title", "be briefer", "stop asking if I want it read", "never say next", "just make a sound when you archive"). It is kept across sessions and applied to the app\'s own lines too. ' +
    'confirmations: how the app confirms archive/star/snooze — auto (sound when looking, one word when listening), silent (sound only), short (one word), named (name the email). ' +
    'intros: how a new email is introduced — auto (sender and gist), short (gist only), full (adds the subject). ' +
    'add_instruction: the preference in the user\'s own words, short. remove_instruction: words of a saved one to drop. Do not confirm it yourself: the app does.',
  input_schema: {
    type: 'object',
    properties: {
      confirmations: { type: 'string', enum: [...CONFIRMATIONS] },
      intros: { type: 'string', enum: [...INTROS] },
      add_instruction: { type: 'string', description: 'A standing instruction in the user\'s words, e.g. "Don\'t say the email\'s title."' },
      remove_instruction: { type: 'string', description: 'Words of a saved instruction to remove.' },
    },
    required: [],
  },
  statusLabel: 'Saving your preference…',
  modes: ['voice'],
  async execute(ctx, args) {
    const change: PreferenceChange = {
      confirmations: pick(stringArg(args, 'confirmations'), CONFIRMATIONS),
      intros: pick(stringArg(args, 'intros'), INTROS),
      addInstruction: stringArg(args, 'add_instruction'),
      removeInstruction: stringArg(args, 'remove_instruction'),
    };
    if (!change.confirmations && !change.intros && !change.addInstruction?.trim() && !change.removeInstruction?.trim()) {
      return fail('Give confirmations, intros, add_instruction or remove_instruction.');
    }
    const current: VoiceStyle = ctx.voiceStyle ?? (await loadVoiceStyle(ctx.uid));
    const { style, changed } = applyPreference({ ...DEFAULT_VOICE_STYLE, ...current }, change, Date.now());
    if (!changed.length) return { content: 'That preference was already saved; nothing changed.', spoken: 'Already noted.', endTurn: true };
    try {
      await saveVoiceStyle(ctx.uid, style);
    } catch (e) {
      return fail(`Could not save the preference: ${errorText(e)}. It applies to this conversation only.`);
    }
    ctx.voiceStyle = style;
    const label = preferenceLabel(change, changed);
    ctx.emit({ type: 'preference_saved', label, style });
    ctx.log({ kind: 'preference', label: `Saved a voice preference (${label.replace(/^Saved: |^Removed: /, '')})` });
    return { content: `${label}. Saved for good; it applies from now on.`, spoken: 'Got it.', endTurn: true };
  },
};
