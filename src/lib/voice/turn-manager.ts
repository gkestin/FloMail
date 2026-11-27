/**
 * Voice turn state machine (docs/VOICE-V3.md §3, §4). Pure: no DOM, no timers
 * (the caller ticks it at `deadline()`), fully unit-tested in scripts/test-voice.mjs.
 *
 * Inputs: STT text, taps, and what the agent side is doing (turn in flight,
 * tool running, audio playing). Outputs: effects for the engine — update the
 * live user bubble, finalize it and send exactly that text, interrupt the agent.
 */
import { UtteranceAssembler, profileFor, type AssemblerOut, type AssemblerProfile } from './assembler';
import { admit, isStopOnly } from './barge';
import { hasWords, isFillerOnly } from './text';

export type VoiceState = 'idle' | 'connecting' | 'listening' | 'hearing' | 'thinking' | 'acting' | 'speaking' | 'paused' | 'error';

export type InterruptReason = 'voice' | 'stopword' | 'tap' | 'typed' | 'navigate' | 'pause';

export type TurnInput =
  | { type: 'connect' }
  | { type: 'ready' }
  | { type: 'pause' }
  | { type: 'fail' }
  | { type: 'end' }
  | { type: 'sttInterim'; text: string }
  | { type: 'sttFinal'; text: string; turnProbability?: number }
  | { type: 'sttReplaced' }
  | { type: 'tick' }
  | { type: 'tap' }
  | { type: 'turnStarted' }
  | { type: 'toolStarted' }
  | { type: 'toolFinished' }
  | { type: 'turnEnded' }
  | { type: 'speech'; pending: boolean; audible: boolean };

export type TurnEffect =
  | { type: 'state'; state: VoiceState }
  /** Show / update the live (dim) user bubble. */
  | { type: 'userInterim'; text: string }
  /** The utterance is final. `send` → start a turn with exactly this text. */
  | { type: 'userFinal'; text: string; send: boolean }
  /** Nothing usable was heard: remove the live bubble. */
  | { type: 'userDiscard'; reason: 'garbage' | 'empty' }
  /** Stop agent audio now, cut captions, abort (or drain) the turn in flight. */
  | { type: 'interrupt'; reason: InterruptReason }
  /** Ask the STT adapter to close the current utterance (tap-to-send). */
  | { type: 'forceEndOfTurn' }
  | { type: 'ignored'; reason: string; text: string };

export interface TurnManagerDeps {
  now(): number;
  /** Words the agent audibly spoke in the last ~6 s (echo filter). */
  recentAgentWords(): readonly string[];
}

export interface TurnManagerOptions {
  profile: AssemblerProfile;
  /** Settings → "Interrupt by voice". Off = tap to interrupt while the agent speaks. */
  voiceInterrupt: boolean;
}

type Phase = 'idle' | 'connecting' | 'live' | 'paused' | 'error';

export interface TurnFlags {
  phase: Phase;
  hearing: boolean;
  turnActive: boolean;
  tools: number;
  speechPending: boolean;
  audible: boolean;
}

export function deriveState(f: TurnFlags): VoiceState {
  if (f.phase !== 'live') return f.phase === 'idle' ? 'idle' : f.phase;
  if (f.hearing) return 'hearing';
  if (f.audible) return 'speaking';
  if (f.tools > 0) return 'acting';
  if (f.turnActive || f.speechPending) return 'thinking';
  return 'listening';
}

export class TurnManager {
  private flags: TurnFlags = { phase: 'idle', hearing: false, turnActive: false, tools: 0, speechPending: false, audible: false };
  private assembler: UtteranceAssembler;
  private current: VoiceState = 'idle';
  private voiceInterrupt: boolean;

  constructor(
    private readonly deps: TurnManagerDeps,
    options: TurnManagerOptions = { profile: profileFor('deepgram-flux'), voiceInterrupt: true },
  ) {
    this.assembler = new UtteranceAssembler(options.profile);
    this.voiceInterrupt = options.voiceInterrupt;
  }

  get state(): VoiceState {
    return this.current;
  }

  /** Text currently in the live bubble. */
  get liveText(): string {
    return this.flags.hearing ? this.assembler.display : '';
  }

  setProfile(profile: AssemblerProfile): void {
    this.assembler.setProfile(profile);
  }

  setVoiceInterrupt(on: boolean): void {
    this.voiceInterrupt = on;
  }

  /** Epoch ms at which `handle({type:'tick'})` must be called; null = nothing pending. */
  deadline(): number | null {
    return this.flags.phase === 'live' ? this.assembler.deadline : null;
  }

  handle(input: TurnInput): TurnEffect[] {
    const effects: TurnEffect[] = [];
    const f = this.flags;
    switch (input.type) {
      case 'connect':
        f.phase = 'connecting';
        break;
      case 'ready':
        f.phase = 'live';
        break;
      case 'pause':
      case 'fail':
      case 'end':
        if (f.hearing) effects.push({ type: 'userDiscard', reason: 'empty' });
        this.assembler.reset();
        Object.assign(f, { phase: input.type === 'pause' ? 'paused' : input.type === 'fail' ? 'error' : 'idle', hearing: false, turnActive: false, tools: 0, speechPending: false, audible: false });
        break;
      case 'sttInterim':
        if (f.phase === 'live') this.onInterim(input.text, effects);
        break;
      case 'sttFinal':
        if (f.phase === 'live') this.onFinal(input.text, input.turnProbability, effects);
        break;
      case 'sttReplaced':
        if (f.hearing) this.assembler.carryOver(this.deps.now());
        break;
      case 'tick':
        if (f.phase === 'live') this.apply(this.assembler.tick(this.deps.now()), effects);
        break;
      case 'tap':
        this.onTap(effects);
        break;
      case 'turnStarted':
        f.turnActive = true;
        f.tools = 0;
        break;
      case 'toolStarted':
        f.tools += 1;
        break;
      case 'toolFinished':
        f.tools = Math.max(0, f.tools - 1);
        break;
      case 'turnEnded':
        f.turnActive = false;
        f.tools = 0;
        break;
      case 'speech':
        f.speechPending = input.pending;
        f.audible = input.audible;
        break;
    }
    const next = deriveState(f);
    if (next !== this.current) {
      this.current = next;
      effects.push({ type: 'state', state: next });
    }
    return effects;
  }

  private get agentBusy(): boolean {
    const f = this.flags;
    return f.audible || f.turnActive || f.speechPending;
  }

  /** Decides whether STT text may start an utterance; emits the barge-in when it does. */
  private admitText(text: string, effects: TurnEffect[]): boolean {
    if (this.flags.hearing) return true;
    const verdict = admit(text, {
      agentBusy: this.agentBusy,
      agentAudible: this.flags.audible,
      voiceInterrupt: this.voiceInterrupt,
      agentWords: this.deps.recentAgentWords(),
    });
    if (!verdict.admit) {
      if (verdict.reason !== 'empty') effects.push({ type: 'ignored', reason: verdict.reason, text });
      return false;
    }
    if (verdict.bargeIn) {
      effects.push({ type: 'interrupt', reason: verdict.stop ? 'stopword' : 'voice' });
      // The engine stops audio synchronously; reflect it so the state goes straight to `hearing`.
      this.flags.audible = false;
      this.flags.speechPending = false;
    }
    if (verdict.echoPrefix > 0) this.assembler.consume(verdict.echoPrefix);
    this.flags.hearing = true;
    return true;
  }

  private onInterim(text: string, effects: TurnEffect[]): void {
    // Words already sent (tap-to-send) or identified as echo are not new speech.
    const residual = this.assembler.residual(text);
    if (!hasWords(residual) || !this.admitText(residual, effects)) return;
    this.apply(this.assembler.onInterim(text, this.deps.now()), effects);
  }

  private onFinal(text: string, turnProbability: number | undefined, effects: TurnEffect[]): void {
    if (!this.flags.hearing) {
      // A final with no admitted interim before it: pure echo, the tail of a tapped utterance,
      // or a provider that only sends finals.
      const residual = this.assembler.residual(text);
      if (!hasWords(residual) || !this.admitText(residual, effects)) {
        this.assembler.endProviderTurn();
        return;
      }
    }
    this.apply(this.assembler.onFinal(text, { turnProbability }, this.deps.now()), effects);
  }

  private onTap(effects: TurnEffect[]): void {
    const f = this.flags;
    if (f.phase !== 'live') return;
    if (f.hearing) {
      effects.push({ type: 'forceEndOfTurn' });
      this.apply(this.assembler.forceCommit(), effects);
      return;
    }
    if (this.agentBusy) {
      effects.push({ type: 'interrupt', reason: 'tap' });
      f.audible = false;
      f.speechPending = false;
    }
  }

  private apply(out: AssemblerOut, effects: TurnEffect[]): void {
    if (out.commit !== undefined) {
      this.finish(out.commit, effects);
      return;
    }
    if (out.discard) {
      if (this.flags.hearing) effects.push({ type: 'userDiscard', reason: 'empty' });
      this.flags.hearing = false;
      return;
    }
    if (out.display !== undefined && this.flags.hearing) effects.push({ type: 'userInterim', text: out.display });
  }

  private finish(text: string, effects: TurnEffect[]): void {
    this.flags.hearing = false;
    if (!hasWords(text) || isFillerOnly(text)) {
      effects.push({ type: 'userDiscard', reason: 'garbage' });
      return;
    }
    // "Stop." / "Wait a second." is handled here: no server turn.
    effects.push({ type: 'userFinal', text, send: !isStopOnly(text) });
  }
}
