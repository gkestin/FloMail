/**
 * Voice turn state machine (docs/VOICE-V3.md §3, §4). Pure: no DOM, no timers
 * (the caller ticks it at `deadline()`), fully unit-tested in scripts/test-voice.mjs.
 *
 * Inputs: STT text, taps, and what the agent side is doing (turn in flight,
 * tool running, audio playing). Outputs: effects for the engine — update the
 * live user bubble, finalize it and send exactly that text, interrupt the agent.
 */
import { UtteranceAssembler, profileFor, type AssemblerOut, type AssemblerProfile } from './assembler';
import { admit, isStopOnly, type EchoReference } from './barge';
import { hasWords, isFillerOnly } from './text';

export type VoiceState = 'idle' | 'connecting' | 'listening' | 'hearing' | 'thinking' | 'acting' | 'speaking' | 'paused' | 'error';

export type InterruptReason = 'voice' | 'stopword' | 'tap' | 'typed' | 'navigate' | 'pause' | 'replaced';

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
  /** A typed or navigation turn replaces whatever the user was saying. */
  | { type: 'reset' }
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
  | { type: 'userDiscard'; reason: 'garbage' | 'empty' | 'replaced' }
  /** Stop agent audio now, cut captions, abort (or drain) the turn in flight. */
  | { type: 'interrupt'; reason: InterruptReason }
  /** Ask the STT adapter to close the current utterance (tap-to-send). */
  | { type: 'forceEndOfTurn' }
  /** Provider text that did not become (part of) an utterance — never silent: the engine traces it. */
  | { type: 'ignored'; reason: string; text: string; final: boolean };

export interface TurnManagerDeps {
  now(): number;
  /** What the agent audibly said in the current stretch of speech (echo filter); null when nothing was played. */
  echoReference(): EchoReference | null;
}

export interface TurnManagerOptions {
  profile: AssemblerProfile;
  /** Settings → "Interrupt by voice". Off = tap to interrupt while the agent speaks. */
  voiceInterrupt: boolean;
}

/** A short final heard while the agent was busy is kept this long: if the agent goes idle, it counts. */
export const DEFERRED_FINAL_MS = 1500;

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
  /** Earlier text of the provider's current turn was judged echo. */
  private echoTurn = false;
  private deferred: { text: string; turnProbability?: number; until: number } | null = null;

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
    if (this.flags.phase !== 'live') return null;
    const hold = this.assembler.deadline;
    const deferred = this.deferred?.until ?? null;
    if (hold === null) return deferred;
    return deferred === null ? hold : Math.min(hold, deferred);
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
        this.deferred = null;
        this.echoTurn = false;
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
        this.echoTurn = false;
        break;
      case 'tick':
        if (f.phase === 'live') {
          this.apply(this.assembler.tick(this.deps.now()), effects);
          this.expireDeferred(effects);
        }
        break;
      case 'tap':
        this.onTap(effects);
        break;
      case 'reset':
        if (f.hearing) effects.push({ type: 'userDiscard', reason: 'replaced' });
        f.hearing = false;
        this.deferred = null;
        // Whatever the provider still reports for the abandoned utterance is not a new one.
        this.assembler.abandon(this.deps.now());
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
    // The agent just went quiet: a short answer it talked over ("Tomorrow.") is the user's turn after all.
    if (this.deferred && f.phase === 'live' && !this.agentBusy && !f.hearing) this.replayDeferred(effects);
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
  private admitText(text: string, final: boolean, effects: TurnEffect[]): boolean {
    if (this.flags.hearing) return true;
    const verdict = admit(text, {
      agentBusy: this.agentBusy,
      agentAudible: this.flags.audible,
      voiceInterrupt: this.voiceInterrupt,
      echo: this.deps.echoReference(),
      echoTurn: this.echoTurn,
      final,
    });
    if (!verdict.admit) {
      if (verdict.reason === 'echo') this.echoTurn = true;
      if (verdict.reason !== 'empty') effects.push({ type: 'ignored', reason: verdict.reason, text, final });
      return false;
    }
    if (verdict.bargeIn) {
      effects.push({ type: 'interrupt', reason: verdict.stop ? 'stopword' : 'voice' });
      // The engine stops audio synchronously; reflect it so the state goes straight to `hearing`.
      this.flags.audible = false;
      this.flags.speechPending = false;
    }
    this.echoTurn = false;
    this.flags.hearing = true;
    // Words that were waiting for the agent to finish belong to this utterance.
    if (this.deferred) {
      if (this.deps.now() <= this.deferred.until) this.assembler.prefix(this.deferred.text);
      else effects.push({ type: 'ignored', reason: 'too_short', text: this.deferred.text, final: true });
      this.deferred = null;
    }
    return true;
  }

  private onInterim(text: string, effects: TurnEffect[]): void {
    const now = this.deps.now();
    if (!hasWords(text) || this.assembler.swallow(false, now)) return;
    if (!this.admitText(text, false, effects)) return;
    this.apply(this.assembler.onInterim(text, now), effects);
  }

  private onFinal(text: string, turnProbability: number | undefined, effects: TurnEffect[]): void {
    const now = this.deps.now();
    if (this.assembler.swallow(true, now)) return;
    if (!this.flags.hearing) {
      // A final with no admitted interim before it: echo, or a short word while the agent is busy.
      if (!hasWords(text)) {
        this.echoTurn = false;
        return;
      }
      const before = effects.length;
      if (!this.admitText(text, true, effects)) {
        const rejected = effects[effects.length - 1];
        this.echoTurn = false; // the provider turn is over
        // Too short to interrupt — but if the agent stops within a moment, it was an answer.
        if (effects.length > before && rejected.type === 'ignored' && rejected.reason === 'too_short') {
          effects.pop();
          this.deferred = { text, turnProbability, until: now + DEFERRED_FINAL_MS };
        }
        return;
      }
    }
    this.echoTurn = false;
    this.apply(this.assembler.onFinal(text, { turnProbability }, now), effects);
  }

  private replayDeferred(effects: TurnEffect[]): void {
    const held = this.deferred;
    if (!held) return;
    this.deferred = null;
    if (this.deps.now() > held.until) {
      effects.push({ type: 'ignored', reason: 'too_short', text: held.text, final: true });
      return;
    }
    if (!this.admitText(held.text, true, effects)) return; // echo after all: traced by admitText
    this.apply(this.assembler.onFinal(held.text, { turnProbability: held.turnProbability }, this.deps.now()), effects);
  }

  private expireDeferred(effects: TurnEffect[]): void {
    if (!this.deferred || this.deps.now() < this.deferred.until) return;
    effects.push({ type: 'ignored', reason: 'too_short', text: this.deferred.text, final: true });
    this.deferred = null;
  }

  private onTap(effects: TurnEffect[]): void {
    const f = this.flags;
    if (f.phase !== 'live') return;
    if (f.hearing) {
      effects.push({ type: 'forceEndOfTurn' });
      this.apply(this.assembler.forceCommit(this.deps.now()), effects);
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
