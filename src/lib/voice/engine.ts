/**
 * Voice engine (docs/VOICE-V3.md §4): mic → STT → turn manager → brain turn
 * (SSE) → reducer + speech queue → TTS → playback clock → captions.
 * No React here; `useVoiceSession` (session.ts) is the hook around it.
 *
 * Ordering guarantees (the sync contract, §3):
 *  - the final user bubble is committed BEFORE the turn request is sent, and
 *    the request text is exactly the bubble text;
 *  - every UIEvent goes to the reducer and then to the speech queue, in arrival order;
 *  - captions are driven by the playback clock; barge-in stops audio first.
 */
import type { TurnRequest } from '@/lib/agent-client';
import type { AttentionMode, Earcon, SpeakKind, UIEvent } from '@/lib/agent/types';
import { commitLiveUser, dropLiveUser, newerPending, setLiveUser, settleInterruptedTurn, type AgentViewState, type CaptionRef } from '@/lib/agent/view-model';
import { profileFor } from './assembler';
import { claimVoiceAudio, getVoiceAudioContext, pauseVoiceOutput, releaseVoiceAudio, resumeAudio, unlockVoiceOutput } from './audio-context';
import { MicCapture, liveMicTracks, stopAllMicTracks } from './capture';
import type { CardAction, ClientTurnMetrics, ReadingReport, ServerTurnMetrics, SttProviderId, TtsProviderId, VoiceGrants, VoiceTokenRequest, VoiceTurnEvent } from './contract';
import { DuckController } from './duck';
import { EARCON_REPEAT_MS, type EarconName } from './earcons';
import { IdleWatch, autoPauseNotice, type AutoPauseReason } from './idle';
import { ProviderLinks } from './links';
import { TurnMetricsRecorder, formatTimings } from './metrics';
import { pcmDurationMs } from './pcm';
import { PcmPlayback, type OutputInterruption } from './playback';
import { GrantBroker, type VoicePrefs } from './providers';
import { SendGuard, UNDO_SEND_LATE_LINE, UNDO_SEND_LINE } from './send-guard';
import { StatusFiller } from './status-filler';
import { isDismissal } from './barge';
import { SpeechQueue, type SpeechCue, type SpeechMeta } from './speech-queue';
import { RevealStore, Store } from './store';
import { webSpeechSttSupported } from './stt/webspeech';
import { noTrace, type TraceFn } from './trace';
import { TurnManager, type InterruptReason, type TurnEffect, type TurnInput, type VoiceState } from './turn-manager';
import { TURN_TIMEOUT_ERROR, TurnRunner, type TurnOutcome } from './turn-runner';
import { webSpeechTtsSupported } from './tts/webspeech';

export interface VoiceTransport {
  /** `attempt` > 0 is a retry after a failure (refresh the ID token first). */
  fetchGrants(request: VoiceTokenRequest, attempt: number): Promise<VoiceGrants>;
  streamTurn(request: TurnRequest, signal: AbortSignal, onActivity?: () => void): AsyncIterable<UIEvent>;
}

/** What `POST /api/agent/action {kind:'undo_send'}` answered. */
export interface UndoSendResult {
  ok: boolean;
  events: UIEvent[];
  /** The server's own line for it, when it sends one. */
  spoken?: string;
}

/** The shared reducer (useAgentTurn): every UIEvent and every live-bubble change goes through it. */
export interface ReducerBridge {
  dispatch(event: UIEvent): AgentViewState;
  update(fn: (state: AgentViewState) => AgentViewState): AgentViewState;
}

export interface TurnContext {
  tz: string;
  modelId?: string;
  focus?: TurnRequest['focus'];
  draft?: TurnRequest['draft'];
  threadId?: string;
  /**
   * The server owns the voice queue (VOICE-UX §16.6c): `focus` goes out only with
   * `open` (the client's list, once) and `focus_changed` (the email opened by hand).
   */
  serverOwnedFocus?: boolean;
  /** Looking or listening (VOICE-UX §10), sent with every turn. */
  attention?: AttentionMode;
  /** The email whose card is on screen right now (captured at speech onset for spoken turns). */
  displayedThreadId?: string;
  /** Where the reader is, while the email on screen has a reading place. */
  reading?: ReadingReport;
  /** The AI summary sentence last heard or tapped (VOICE-UX-V2 §12.7.1: "where does it say that?"). */
  summarySentence?: { threadId: string; sentence: number };
  /** The v2 screen is on (C0.1): the server introduces a short email as a read in place. */
  ui?: 'v2';
}

export interface VoiceEngineOptions {
  sessionId: string;
  transport: VoiceTransport;
  reducer: ReducerBridge;
  context(): TurnContext;
  prefs(): VoicePrefs;
  /** After the reducer applied an event of a live turn (earcons, list sync). */
  onEvent?(event: UIEvent): void;
  /** The user started speaking (the undo-send clock waits for a spoken "undo"). */
  onUserSpeech?(): void;
  /**
   * Calls the send inside its undo window off (idempotent on the server). The
   * engine applies the result through `apply` so its line is spoken and captioned.
   */
  undoSend?(apply: (result: UndoSendResult) => void): Promise<unknown>;
  /** Web only: pause after this long in a hidden tab with no conversation going on (0 / absent = never). */
  hiddenPauseMs?: number;
  /** Earcons on (default true). */
  earcons?: () => boolean;
  /**
   * A final utterance the screen handles itself (the reader's control words while a
   * read has a place, VOICE-UX §7.6.2). True = consumed: no turn goes to the brain.
   */
  localCommand?: (text: string) => boolean;
  /** "Never mind" was said: the screen drops what it was showing for the request (the answer sheet). */
  onDismiss?: () => void;
  trace?: TraceFn;
  audio?: { context?: () => AudioContext; elementRoute?: boolean; workletUrl?: string };
}

/**
 * A point in the speech that the screen follows (VOICE-UX §7, L20), delivered
 * when it is HEARD (scheduled start + output latency + a small late bias):
 *  - 'cue':   an utterance break was reached — the start of an ack (its earcon),
 *             or the place after the silence between two emails;
 *  - 'start': the first audio of a run of speech (an intro, an answer).
 * `cut`: the audio was stopped before it could be heard (delivered at once).
 */
export interface SpeechBoundary {
  type: 'cue' | 'start';
  /** Caption key of the item that starts here. */
  key: string;
  kind?: SpeakKind | 'model' | 'read';
  threadId?: string | null;
  earcon?: Earcon;
  cut: boolean;
}

export interface VoiceView {
  state: VoiceState;
  error: string | null;
  /** The browser wants a tap before audio can start (iOS). */
  needsGesture: boolean;
  /** The user muted the mic (audio and reading continue; VOICE-UX §6). */
  muted: boolean;
  stt: SttProviderId | null;
  tts: TtsProviderId | null;
  /** "heard→sent 40 ms · first event 310 ms · …" for the last turn. */
  timings: string | null;
}

const TICK_MS = 60;
/** After a tap or key, the next intro waits until this long has passed without input (§7.1 rapid input). */
export const INTRO_HOLD_MS = 800;
/** Audio-only: the end-of-turn tick plays only if no earcon or speech starts within this (L19). */
export const TICK_WAIT_MS = 700;
/** A tool that was running when the user interrupted gets this long to report before the next turn goes out. */
const SETTLE_MS = 1200;
const FOCUS_DEBOUNCE_MS = 250;
/** The "paused" earcon plays on the shared context: let it be heard before the audio clock stops. */
const PAUSE_SUSPEND_DELAY_MS = 700;
/** After the close earcon (≈ 350 ms) and the playback graph (disposed at 400 ms). */
const END_RELEASE_DELAY_MS = 700;
/** A turn waits at most this long for an undo-send that is still in flight. */
const UNDO_WAIT_MS = 2500;
const TURN_TIMEOUT_LINE = "Sorry — I'm not getting an answer. Try that again in a moment.";
const newId = (): string => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

export class VoiceEngine {
  readonly view = new Store<VoiceView>({ state: 'idle', error: null, needsGesture: false, muted: false, stt: null, tts: null, timings: null });
  readonly reveals = new RevealStore();
  private readonly trace: TraceFn;
  private readonly turns: TurnManager;
  private readonly queue: SpeechQueue;
  private readonly runner: TurnRunner;
  private readonly broker: GrantBroker;
  private readonly links: ProviderLinks;
  private readonly metrics = new TurnMetricsRecorder();
  private ctx: AudioContext | null = null;
  private capture: MicCapture | null = null;
  private playback: PcmPlayback | null = null;
  private levelListeners = new Set<(level: number) => void>();
  private captureCleanup: Array<() => void> = [];
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private focusTimer: ReturnType<typeof setTimeout> | null = null;
  private notices = new Set<string>();
  private greeted = false;
  private ended = false;
  private startSeq = 0;
  private pendingInterrupted: { spokenText: string } | null = null;
  private lastClient: ClientTurnMetrics | null = null;
  private lastServer: ServerTurnMetrics | null = null;
  private lastCaption: CaptionRef | null = null;
  private speechStartAt: number | undefined;
  private lastSpeechAt: number | undefined;
  /** Bumped each time the turn manager judges recogniser text to be the agent's own voice (echo). */
  private echoJudged = 0;
  private sendChain: Promise<void> = Promise.resolve();
  private sendSeq = 0;
  private wasAudible = false;
  private readonly idle: IdleWatch;
  private readonly guard: SendGuard;
  /** Who answers the utterance that called a send off: still unknown / the undo's own line / the brain turn it went on to. */
  private undoReply: 'wait' | 'say' | 'turn' | null = null;
  private undoLine: string | null = null;
  /** Speed the current voice synthesizes at (vendor-native; captions are estimated with it). */
  private ttsSpeed = 1;
  /** Playback track → what starts there (boundary callbacks). */
  private trackMeta = new Map<string, Omit<SpeechBoundary, 'cut'>>();
  private boundaryListeners = new Set<(b: SpeechBoundary) => void>();
  private outputListeners = new Set<(why: OutputInterruption) => void>();
  private earconSeq = 0;
  private lastEarcon: { name: EarconName; at: number } | null = null;
  private playbackCleanup: Array<() => void> = [];
  /** The card on screen when the user started speaking ("it" = what Greg saw, §16.6b). */
  private speechDisplayed: string | undefined;
  /** Last tap / key on a card (intros wait INTRO_HOLD_MS after rapid input, §7.1). */
  private lastInputAt = Number.NEGATIVE_INFINITY;
  /** Read audio was cut (barge-in, a call, a turn replaced it): the reader keeps its place. */
  private readCutListeners = new Set<(why: InterruptReason) => void>();
  /** A speed chosen in the session (reading transport / "faster"), over the setting. */
  private speedOverride: number | null = null;
  /** Duck then commit (L17): voice onset ducks the agent; admitted words stop it; else it comes back. */
  private readonly duck = new DuckController();
  /** Last time anything was scheduled to sound (earcon, cue, speech) — the end-of-turn tick waits for it. */
  private lastSoundAt = Number.NEGATIVE_INFINITY;
  private endTickTimer: ReturnType<typeof setTimeout> | null = null;
  /** T6 client half: the spoken status of a slow tool in Full (docs/VOICE-TOOLS.md §13.15). */
  private readonly filler: StatusFiller;
  /** When the turn in flight was decided (end of the user's speech / the tap): the filler counts from it. */
  private turnDecidedAt = 0;

  constructor(private readonly opts: VoiceEngineOptions) {
    this.trace = opts.trace ?? noTrace;
    const now = (): number => performance.now();
    this.queue = new SpeechQueue({
      tts: () => this.links.tts,
      playedMs: (id) => Math.max(this.playback?.playedMs(id) ?? 0, this.links.tts?.clock?.playedMs(id) ?? 0),
      now,
      speed: () => this.ttsSpeed,
      onFeed: (utteranceId, text) => this.trace('tts_feed', { utteranceId, text }),
      cue: (cue) => this.onCue(cue),
      utteranceBegins: (utteranceId, meta) => this.rememberTrack(utteranceId, { type: 'start', key: meta.key, kind: meta.kind, threadId: meta.threadId }),
      onStall: (utteranceId) => {
        this.trace('tts_stall', { utteranceId });
        // Text went in and nothing came out: next provider. No connection at all: open one.
        if (this.links.tts?.ready) this.links.ttsStalled();
        else void this.links.ensureTts();
      },
    });
    this.turns = new TurnManager({ now, echoReference: () => this.queue.echoReference() }, { profile: profileFor('deepgram-flux'), voiceInterrupt: opts.prefs().voiceInterrupt });
    this.runner = new TurnRunner({
      streamTurn: (request, signal, onActivity) => opts.transport.streamTurn(request, signal, onActivity),
      apply: (event, info) => this.applyEvent(event, info.muted),
      onStart: () => {
        this.metrics.requestSent(now());
        this.input({ type: 'turnStarted' });
      },
      onEnd: (_turn, outcome, error) => this.onTurnEnd(outcome, error),
      onRetry: (turn) => {
        this.trace('turn_retry', { turn });
        this.notice(`turn-retry:${turn}`, 'No answer yet — trying again.');
      },
    });
    this.idle = new IdleWatch({ idleMs: () => opts.prefs().idlePauseMs, hiddenMs: () => opts.hiddenPauseMs ?? 0 });
    this.filler = new StatusFiller({
      now: () => performance.now(),
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      // Nothing audible and nothing waiting to be said (the turn's utterance may stay open between lines).
      canSpeak: () => !this.ended && this.isLive() && this.opts.context().attention === 'eyes-free' && !this.wasAudible && !this.queue.unfed && this.turns.state !== 'hearing' && this.runner.busy && !this.runner.draining,
      say: (text) => {
        this.trace('filler', { text });
        // Part of the turn in flight (its queue turn is open): the real answer follows it.
        this.applyEvent({ type: 'speak', kind: 'canned', text }, false);
      },
    });
    this.guard = new SendGuard({
      // A pending item newer than the send (an unsubscribe) is what "undo" / "stop" stop first (§14.1):
      // then the guard stands down and the server's undo order decides (and names it).
      pending: () => {
        const s = opts.reducer.update((st) => st);
        return !!opts.undoSend && !!s.pendingSend && !(s.voice.pending.length && newerPending(s));
      },
      reminder: () => !!opts.reducer.update((s) => s).pendingSend?.followUp,
      undo: () => {
        this.trace('undo_send', {});
        this.undoReply = 'wait';
        this.undoLine = null;
        return opts.undoSend ? opts.undoSend((result) => this.onUndoResult(result)) : Promise.resolve();
      },
    });
    this.broker = new GrantBroker({
      fetchGrants: (request, attempt) => opts.transport.fetchGrants(request, attempt),
      sessionId: opts.sessionId,
      prefs: () => this.prefs(),
      threadId: () => opts.context().threadId,
      local: () => ({ stt: webSpeechSttSupported(), tts: webSpeechTtsSupported(), lang: typeof navigator !== 'undefined' ? navigator.language || 'en-US' : 'en-US' }),
      now: () => Date.now(),
    });
    this.links = new ProviderLinks({
      broker: this.broker,
      trace: this.trace,
      handlers: {
        sttInterim: (e) => this.onSttInterim(e.text),
        sttEndOfTurn: (e) => {
          this.trace('stt_final', { text: e.text, reason: e.reason });
          this.input({ type: 'sttFinal', text: e.text, turnProbability: e.turnProbability });
        },
        sttReplaced: () => this.input({ type: 'sttReplaced' }),
        sttReady: (provider) => {
          this.turns.setProfile(profileFor(provider));
          this.view.set({ stt: provider });
          this.metrics.setSttProvider(provider);
        },
        sttFailed: (message) => this.fail(message),
        ttsAudio: (e) => {
          this.queue.onAudio(e, pcmDurationMs(e.pcm.length, e.sampleRate));
          this.playback?.enqueue(e.utteranceId, e.pcm, e.sampleRate);
          this.trace('tts_audio', { utteranceId: e.utteranceId, ms: Math.round(pcmDurationMs(e.pcm.length, e.sampleRate)), alignment: e.alignment });
        },
        ttsMark: (e) => {
          this.queue.onMark(e);
          this.trace('tts_mark', { ...e });
        },
        ttsUtteranceDone: (id) => this.queue.onUtteranceDone(id),
        ttsLost: () => this.dropLostSpeech(this.queue.onTtsLost()),
        ttsReady: (provider, grant) => {
          // Speed is the vendor's own (pitch-safe, VOICE-V3 §9.8): the grant says what it applies.
          // Playback never resamples (`playbackRate` stays 1).
          this.ttsSpeed = grant.provider === 'webspeech' ? (grant.rate ?? this.prefs().speed) : (grant.speed ?? 1);
          // A session speed for a voice that takes it per utterance (ElevenLabs).
          if (this.speedOverride !== null && this.links.tts?.setSpeed) this.ttsSpeed = this.links.tts.setSpeed(this.speedOverride);
          if (this.view.get().tts !== provider) this.queue.resetRate();
          this.queue.setSilent(false);
          this.view.set({ tts: provider });
          this.metrics.setTtsProvider(provider);
          this.queue.tick();
        },
        ttsSilent: () => {
          this.dropLostSpeech(this.queue.setSilent(true));
          this.view.set({ tts: null });
          this.notice('tts:none', "No voice is available right now — replies are shown as text.");
        },
        notice: (key, text) => this.notice(key, text),
        speechOwed: () => this.queue.pending,
        idle: () => this.turns.state === 'listening' && !this.runner.busy,
      },
    });
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /** Opens the mic and the providers. Call from a user gesture when `needsGesture` is set. */
  async start(): Promise<void> {
    const state = this.turns.state;
    if (state !== 'idle' && state !== 'paused' && state !== 'error') return;
    // A later end()/pause()/start() invalidates this attempt (React StrictMode mounts twice in dev).
    const seq = ++this.startSeq;
    const stale = (): boolean => seq !== this.startSeq;
    this.ended = false;
    this.view.set({ error: null, needsGesture: false });
    this.input({ type: 'connect' });
    let capture: MicCapture | null = null;
    try {
      claimVoiceAudio();
      const ctx = (this.opts.audio?.context ?? getVoiceAudioContext)();
      this.ctx = ctx;
      // Still inside the tap that (re)starts the voice: the iOS output element, paused with the voice, plays again.
      unlockVoiceOutput(ctx);
      const running = await resumeAudio(ctx);
      if (stale()) return;
      if (!running) {
        this.view.set({ needsGesture: true });
        this.input({ type: 'end' });
        return;
      }
      if (!this.playback) this.attachPlayback(new PcmPlayback(ctx, { elementRoute: this.opts.audio?.elementRoute }));
      capture = new MicCapture(ctx, this.opts.audio?.workletUrl);
      await capture.start();
      if (stale()) {
        capture.stop();
        return;
      }
      this.capture = capture;
      this.captureCleanup.push(
        capture.onFrame((frame) => {
          const stt = this.links.stt;
          if (stt?.needsAudio) stt.sendAudio(frame.pcm);
        }),
        capture.onLevel((level) => this.levelListeners.forEach((fn) => fn(level))),
        capture.onOnset((onset) => this.onVoiceOnset(onset)),
        capture.onError((e) => this.fail(e.kind === 'denied' ? 'Microphone access was blocked.' : `The microphone stopped working (${e.message}).`)),
        capture.onRunning((isRunning) => this.view.set({ needsGesture: !isRunning })),
      );
    } catch (e) {
      capture?.stop();
      if (stale()) return;
      const kind = (e as { kind?: string }).kind;
      this.fail(kind === 'denied' ? 'Microphone access is blocked. Allow the microphone for FloMail, then reconnect.' : `Couldn't start the microphone: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.broker.reset();
    this.touch();
    if (typeof document !== 'undefined') {
      this.idle.setHidden(document.visibilityState === 'hidden', performance.now());
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    // The greeting does not wait for the speech sockets: the queue holds it until the voice is ready.
    if (!this.greeted) {
      this.greeted = true;
      this.sendTurn({ event: 'open' });
    }
    try {
      await this.links.open();
    } catch (e) {
      if (!stale()) this.fail(`Couldn't connect the voice services: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (stale() || this.turns.state !== 'connecting') return;
    this.input({ type: 'ready' });
    this.trace('ready', { stt: this.view.get().stt, tts: this.view.get().tts });
  }

  /** Mic closed, sockets closed, nothing billed. `resume()` reconnects without a greeting. */
  pause(): void {
    if (this.turns.state === 'paused' || this.turns.state === 'idle') return;
    this.shutdown();
    this.input({ type: 'pause' });
    const ctx = this.ctx;
    setTimeout(() => {
      if (!ctx || this.ctx !== ctx || this.turns.state !== 'paused') return;
      void ctx.suspend().catch(() => undefined);
      pauseVoiceOutput(ctx);
    }, PAUSE_SUSPEND_DELAY_MS);
  }

  resume(): Promise<void> {
    return this.start();
  }

  end(): void {
    this.ended = true;
    // A session started again later is a new one: it gets its own opening turn.
    this.greeted = false;
    this.shutdown();
    this.input({ type: 'end' });
    // The close earcon was just scheduled on this playback: let it be heard before the graph goes.
    const playback = this.playback;
    this.playback = null;
    this.playbackCleanup.splice(0).forEach((off) => off());
    if (playback) setTimeout(() => playback.dispose(), 400);
    // Then the audio itself goes (iOS: a context and output element left running tick after the mic closed).
    // A context the caller passed in (tests, the harness) is the caller's to close.
    const ctx = this.opts.audio?.context ? null : this.ctx;
    this.ctx = null;
    const since = performance.now();
    if (ctx) setTimeout(() => releaseVoiceAudio(ctx, since), END_RELEASE_DELAY_MS);
  }

  /** Boundaries of the speech as they are heard (the choreographer swaps cards on them). */
  onBoundary(fn: (boundary: SpeechBoundary) => void): () => void {
    this.boundaryListeners.add(fn);
    return () => this.boundaryListeners.delete(fn);
  }

  /** The platform took the audio away (headphones out, call, Siri): agent speech was stopped. */
  onOutputInterrupted(fn: (why: OutputInterruption) => void): () => void {
    this.outputListeners.add(fn);
    return () => this.outputListeners.delete(fn);
  }

  /**
   * Plays an earcon through the playback graph, after whatever is scheduled (it never
   * collides with a sentence). The same earcon twice within 300 ms plays once; a
   * different one always plays (L19).
   */
  earcon(name: EarconName): void {
    const now = performance.now();
    if (this.lastEarcon && this.lastEarcon.name === name && now - this.lastEarcon.at < EARCON_REPEAT_MS) return;
    if (!this.playback || this.opts.earcons?.() === false) return;
    this.lastEarcon = { name, at: now };
    this.lastSoundAt = now;
    this.earconSeq += 1;
    this.playback.cue(`e${this.earconSeq}`, { earcon: name });
    this.trace('earcon', { name });
  }

  /** Speech volume down while the user may be starting to talk (L17); `restoreSpeech` undoes it. */
  duckSpeech(): void {
    this.playback?.duck();
  }

  restoreSpeech(): void {
    this.playback?.restore();
  }

  /** Output latency the boundaries are corrected for (ms). */
  outputLatencyMs(): number {
    return this.playback?.latencyMs() ?? 0;
  }

  onLevel(fn: (level: number) => void): () => void {
    this.levelListeners.add(fn);
    return () => this.levelListeners.delete(fn);
  }

  /** Point-in-time audio positions and open resources (dev harness: captions are checked against the playback clock). */
  debug(): { positions: ReturnType<SpeechQueue['positions']>; playing: boolean; micTracks: number; connections: { stt: boolean; tts: boolean }; schedule: ReturnType<PcmPlayback['scheduleLog']> | null } {
    return { positions: this.queue.positions(), playing: this.wasAudible, micTracks: liveMicTracks(), connections: { stt: !!this.links.stt, tts: !!this.links.tts }, schedule: this.playback?.scheduleLog() ?? null };
  }

  /** Heard position (ms) of a playback track (the reading controller follows the voice with it). */
  playedMs(trackId: string): number {
    return Math.max(this.playback?.playedMs(trackId) ?? 0, this.links.tts?.clock?.playedMs(trackId) ?? 0);
  }

  // ── user actions ───────────────────────────────────────────────────────────

  /** The big mic button: start / resume / send now / interrupt, depending on the state. */
  tap(): void {
    const state = this.turns.state;
    // iOS suspended the context (call, Siri, background): this tap is the gesture that brings it back.
    if (this.view.get().needsGesture && this.ctx && state !== 'idle') void this.ctx.resume().catch(() => undefined);
    this.playback?.unlock();
    this.touch();
    if (state === 'idle' || state === 'error') void this.start();
    else if (state === 'paused') void this.resume();
    else this.input({ type: 'tap' });
  }

  /** A typed turn: same brain, same stream; the reply is spoken. */
  sendText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.touch();
    this.replaceTurn('typed');
    // Not connected (paused / mic blocked): the reply is text only.
    if (!this.isLive()) this.queue.setSilent(true);
    this.speechDisplayed = undefined;
    const displayed = this.opts.context().displayedThreadId;
    this.opts.reducer.update((s) => commitLiveUser(dropLiveUser(s), trimmed, displayed));
    this.trace('final', { text: trimmed, send: true, source: 'typed' });
    this.speechStartAt = undefined;
    this.lastSpeechAt = undefined;
    this.sendTurn({ text: trimmed });
  }

  /** First keystroke in the text box: the agent stops talking. */
  typing(): void {
    this.touch();
    if (this.queue.pending || this.wasAudible) this.interruptAgent('typed');
  }

  /**
   * "Never mind" / "forget it" (docs/VOICE-TOOLS.md §13.14): a control word — whatever the agent
   * is saying or running stops (read-only tools are not waited for), nothing goes to the brain,
   * and the answer sheet closes. True = consumed.
   */
  private dismiss(text: string): boolean {
    if (!isDismissal(text)) return false;
    this.trace('dismissed', { text, busy: this.runner.busy });
    if (this.runner.busy || this.queue.pending || this.wasAudible) this.interruptAgent('stopword');
    this.opts.onDismiss?.();
    return true;
  }

  /**
   * A card button or key (VOICE-UX §5, §16.6a): whatever the agent is saying or
   * doing stops (the turn in flight is drained, ≤ SETTLE_MS), then the action
   * runs as a `card_action` event turn under the session lock.
   */
  cardAction(action: CardAction): void {
    this.touch();
    this.lastInputAt = performance.now();
    this.replaceTurn('tap');
    if (!this.isLive()) this.queue.setSilent(true);
    this.trace('card_action', { ...action });
    this.sendTurn({ event: 'card_action', cardAction: action });
  }

  /**
   * Nothing is going on: the user is not talking, no turn is in flight, nothing is
   * queued or audible (the agent's words or a read), no undo is on its way.
   */
  get quiet(): boolean {
    const state = this.view.get().state;
    if (state === 'hearing' || state === 'thinking' || state === 'acting' || state === 'speaking' || state === 'connecting') return false;
    return !this.runner.busy && !this.queue.pending && !this.wasAudible && !this.guard.inFlight;
  }

  /**
   * The automatic retry of a failed card action (§7.9): a `card_action` turn like a
   * tap, but it never cuts anyone off — sent only while idle (no reset, no
   * interrupt). Returns false when now is not the time; the caller tries later.
   */
  retryAction(action: CardAction): boolean {
    if (this.ended || !this.quiet) return false;
    if (!this.isLive()) this.queue.setSilent(true);
    this.trace('card_action', { ...action, auto: true });
    this.sendTurn({ event: 'card_action', cardAction: action });
    return true;
  }

  /**
   * Events that came back from POST /api/agent/action (a Send / Discard / Undo tap):
   * the agent stops, then they are applied and spoken like a turn (earcons included).
   */
  applyExternal(events: UIEvent[]): void {
    if (this.ended) return;
    this.touch();
    if (this.queue.pending || this.wasAudible) this.interruptAgent('tap');
    if (!this.isLive()) this.queue.setSilent(true);
    this.queue.beginTurn();
    for (const event of events) if (event.type !== 'turn_done') this.applyEvent(event, false);
    this.queue.endTurn();
    this.reveals.apply(this.queue.collectReveals());
    this.syncSpeech();
    if (this.isLive()) void this.links.ensureTts();
  }

  /**
   * Read-aloud owned by the client (VOICE-UX §9): these sentences go to the
   * voice as read items (never what the agent "said"), after `lead` if any.
   * Paused / not connected: nothing plays (the reader keeps its place).
   */
  readAloud(items: ReadonlyArray<{ key: string; text: string }>, options: { threadId: string; lead?: string }): boolean {
    if (this.ended || !this.isLive() || this.view.get().tts === null) return false;
    this.touch();
    // One stretch of read audio = one TTS utterance: open a turn unless one is open (a turn in flight).
    const ownTurn = !this.queue.turnIsOpen;
    if (ownTurn) this.queue.beginTurn();
    if (options.lead) this.queue.pushSpeak(`${items[0]?.key ?? 'read'}~lead`, options.lead, { kind: 'read', threadId: options.threadId });
    for (const item of items) this.queue.pushSpeak(item.key, item.text, { kind: 'read', threadId: options.threadId });
    if (ownTurn) this.queue.endTurn();
    this.reveals.apply(this.queue.collectReveals());
    this.syncSpeech();
    void this.links.ensureTts();
    this.trace('read', { from: items[0]?.key, count: items.length, lead: options.lead });
    return true;
  }

  /** Stops whatever is being said (the read) without aborting a turn. */
  stopSpeech(): void {
    const result = this.queue.interrupt();
    this.playback?.stop(result.cancelled);
    if (result.cut) this.pendingInterrupted = { spokenText: result.spokenText };
    this.reveals.apply(this.queue.collectReveals());
    this.syncSpeech();
  }

  /** Read audio was cut by something else than the reader (barge-in, a call, a turn replaced it). */
  onReadCut(fn: (why: InterruptReason) => void): () => void {
    this.readCutListeners.add(fn);
    return () => this.readCutListeners.delete(fn);
  }

  /**
   * Speaking speed for this session (reading transport, "faster"): native only
   * (VOICE-UX §8.5). ElevenLabs takes it per context — the next utterance opens
   * one at the new speed; Aura takes it per connection — the voice reconnects.
   * Returns how it applies.
   */
  setSpeed(speed: number): 'context' | 'reconnect' | 'later' {
    this.speedOverride = speed;
    const tts = this.links.tts;
    if (tts?.setSpeed) {
      this.ttsSpeed = tts.setSpeed(speed);
      this.trace('speed', { speed: this.ttsSpeed, how: 'context' });
      return 'context';
    }
    if (!this.isLive()) return 'later';
    this.trace('speed', { speed, how: 'reconnect' });
    this.broker.reset();
    void this.links.reopenTts();
    return 'reconnect';
  }

  get speed(): number {
    return this.ttsSpeed;
  }

  /** Mute = the mic only (VOICE-UX §6): speech and reading go on. Never pause(), which closes the voice. */
  setMuted(on: boolean): void {
    if (this.view.get().muted === on) return;
    this.view.set({ muted: on });
    this.trace('muted', { on });
    if (on) this.input({ type: 'reset' });
    this.applyMute();
  }

  /** The user opened another thread by hand: the brain introduces it. */
  focusChanged(): void {
    if (this.focusTimer) clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => {
      this.focusTimer = null;
      if (this.ended || !this.isLive()) return;
      this.replaceTurn('navigate');
      this.sendTurn({ event: 'focus_changed' });
    }, FOCUS_DEBOUNCE_MS);
  }

  /** Settings changed while the session is live. */
  prefsChanged(changed: { stt?: boolean; tts?: boolean }): void {
    this.turns.setVoiceInterrupt(this.opts.prefs().voiceInterrupt);
    if (!this.isLive()) return;
    if (changed.tts) {
      this.broker.reset();
      void this.links.reopenTts();
    }
    if (changed.stt) void this.links.reopenStt();
  }

  // ── STT → turn manager ─────────────────────────────────────────────────────

  private onSttInterim(text: string): void {
    const now = performance.now();
    this.trace('stt_interim', { text });
    if (this.turns.liveText === '') this.speechStartAt = now;
    this.lastSpeechAt = now;
    const echoBefore = this.echoJudged;
    this.input({ type: 'sttInterim', text });
    if (this.echoJudged !== echoBefore) {
      // What the recogniser hears is the agent's own voice coming back through the mic (the echo the
      // canceller let through): nobody is talking — the ducked voice comes back NOW. (Extending the duck
      // on every echo transcript held a read at 25 % for as long as it played: lines "skipped".)
      if (this.duck.settled() === 'restore') this.restoreFromDuck('echo');
      return;
    }
    // Someone is still talking while the voice is ducked: wait longer before bringing it back.
    this.duck.interim(now);
  }

  private input(input: TurnInput): void {
    this.perform(this.turns.handle(input));
    const deadline = this.turns.deadline();
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = deadline === null ? null : setTimeout(() => this.input({ type: 'tick' }), Math.max(0, deadline - performance.now()));
  }

  private perform(effects: TurnEffect[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case 'interrupt':
          this.interruptAgent(effect.reason);
          break;
        case 'userInterim':
          this.touch();
          this.opts.reducer.update((s) => setLiveUser(s, effect.text));
          this.trace('interim', { text: effect.text });
          // "Stop!" / "Wait" / "No" while a send is in its undo window calls it off now, on interim text.
          this.guard.heard(effect.text);
          break;
        case 'userFinal': {
          this.touch();
          // A send in its undo window comes first: "stop" then calls the send off, never the reader.
          if (this.guard.consumeLocal(effect.text, (text) => this.dismiss(text) || (this.opts.localCommand?.(text) ?? false))) {
            // The reader's control word: shown nowhere, sent nowhere (§7.6.2).
            this.opts.reducer.update(dropLiveUser);
            this.speechDisplayed = undefined;
            this.trace('final', { text: effect.text, send: false, source: 'voice', local: true });
            break;
          }
          // Commit the bubble first; the request below carries exactly this string.
          const displayed = this.speechDisplayed ?? this.opts.context().displayedThreadId;
          this.opts.reducer.update((s) => commitLiveUser(s, effect.text, displayed));
          const send = this.guard.finish(effect.text, effect.send);
          this.trace('final', { text: effect.text, send, source: 'voice' });
          if (this.undoReply === 'wait') this.undoReply = send ? 'turn' : 'say';
          if (send) {
            this.sendTurn({ text: effect.text });
            this.armEndTick();
          } else this.sayUndoLine();
          break;
        }
        case 'userDiscard':
          this.speechDisplayed = undefined;
          this.opts.reducer.update(dropLiveUser);
          this.trace('discard', { reason: effect.reason });
          this.guard.drop();
          if (this.undoReply === 'wait') this.undoReply = 'say';
          this.sayUndoLine();
          break;
        case 'forceEndOfTurn':
          this.links.stt?.forceEndOfTurn();
          break;
        case 'ignored':
          // Never silent: every piece of provider text that did not become an utterance is on the trace.
          this.trace('ignored', { reason: effect.reason, text: effect.text, final: effect.final });
          if (effect.reason === 'echo') this.echoJudged += 1;
          break;
        case 'state': {
          // Effects of this batch may have re-entered the state machine (a turn started, audio stopped):
          // the machine's current state is the truth, not the value computed when the batch was built.
          const state = this.turns.state;
          const previous = this.view.get().state;
          if (state === previous) break;
          this.view.set({ state });
          // Session open / close earcons (L19), through the playback graph.
          if (previous === 'connecting' && state !== 'error' && state !== 'idle' && state !== 'paused') this.earcon('open');
          else if (state === 'error') this.earcon('error');
          else if ((state === 'paused' || state === 'idle') && previous !== 'connecting') this.earcon('close');
          this.trace('state', { state });
          if (state === 'hearing') {
            // "It" means the card on screen when the user started talking.
            this.speechDisplayed = this.opts.context().displayedThreadId;
            this.opts.onUserSpeech?.();
            // The reply will need a voice in about a second: reopen an idle-closed socket now.
            void this.links.ensureTts();
          }
          break;
        }
      }
    }
  }

  // ── turns ──────────────────────────────────────────────────────────────────

  private sendTurn(what: { text?: string; event?: VoiceTurnEvent; cardAction?: CardAction }): void {
    const decidedAt = performance.now();
    this.filler.reset();
    this.turnDecidedAt = decidedAt;
    const speechStartAt = this.speechStartAt;
    const lastSpeechAt = this.lastSpeechAt;
    // A spoken turn is about the card that was on screen when the user began; anything else, the one on screen now.
    const displayed = what.text !== undefined && this.speechDisplayed !== undefined ? this.speechDisplayed : this.opts.context().displayedThreadId;
    this.speechDisplayed = undefined;
    this.speechStartAt = undefined;
    this.lastSpeechAt = undefined;
    // A turn is replaced, never stacked: whatever the agent was still saying or doing stops here.
    if (this.queue.pending || this.wasAudible || (this.runner.busy && !this.runner.draining)) this.interruptAgent('replaced');
    const ticket = ++this.sendSeq;
    const go = (): void => {
      // Only the latest request goes out; one that was overtaken while it waited is dropped.
      if (this.ended || ticket !== this.sendSeq) return;
      const previous = this.metrics.current ?? this.lastClient;
      const turnId = newId();
      const view = this.view.get();
      this.metrics.begin({ turnId, sttProvider: view.stt ?? 'webspeech', ttsProvider: view.tts ?? 'webspeech', endOfTurnAt: decidedAt, speechStartAt, lastSpeechAt });
      const ctx = this.opts.context();
      const sendsFocus = !ctx.serverOwnedFocus || what.event === 'open' || what.event === 'focus_changed';
      const request: TurnRequest = {
        sessionId: this.opts.sessionId,
        mode: 'voice',
        tz: ctx.tz,
        modelId: ctx.modelId,
        focus: sendsFocus ? ctx.focus : undefined,
        draft: ctx.draft,
        voice: { turnId, reflex: this.opts.prefs().reflex },
      };
      if (request.voice) {
        if (ctx.attention) request.voice.attention = ctx.attention;
        if (displayed) request.voice.displayedThreadId = displayed;
        if (ctx.reading) request.voice.reading = ctx.reading;
        if (ctx.summarySentence) request.voice.summarySentence = ctx.summarySentence;
        if (ctx.ui) request.voice.ui = ctx.ui;
        if (what.cardAction) request.voice.cardAction = what.cardAction;
      }
      if (what.text !== undefined) request.text = what.text;
      if (what.event) request.event = what.event;
      if (this.pendingInterrupted && request.voice) request.voice.interrupted = this.pendingInterrupted;
      if (previous && request.voice) request.voice.client = previous;
      this.pendingInterrupted = null;
      this.lastServer = null;
      this.queue.beginTurn();
      this.trace('turn_request', { turnId, text: request.text, event: request.event, voice: request.voice, focus: request.focus });
      this.runner.start(request);
      if (this.isLive()) void this.links.ensureTts();
    };
    // Usually nothing is in flight and the request leaves in this same task.
    const undo = this.guard.inFlight;
    if (!this.runner.busy && !undo) {
      this.sendChain = Promise.resolve();
      go();
      return;
    }
    // "No — change the subject…": the brain must see the session after the undo, not before it.
    const settled = undo ? Promise.race([undo, new Promise<void>((resolve) => setTimeout(resolve, UNDO_WAIT_MS))]) : Promise.resolve();
    this.sendChain = this.sendChain
      .then(() => settled)
      .then(() => this.runner.whenIdle(SETTLE_MS))
      .then(go);
  }

  /** A typed or navigation turn replaces whatever the user was saying and whatever the agent was doing. */
  private replaceTurn(reason: InterruptReason): void {
    this.input({ type: 'reset' });
    this.interruptAgent(reason);
  }

  // ── local replies (no brain turn) ──────────────────────────────────────────

  /** Speaks and captions one line that did not come from a turn (the undo-send receipt, a timeout). */
  private say(text: string): void {
    if (this.ended) return;
    if (!this.isLive()) {
      this.opts.reducer.dispatch({ type: 'notice', text });
      return;
    }
    this.queue.beginTurn();
    this.applyEvent({ type: 'speak', kind: 'canned', text }, false);
    this.queue.endTurn();
    this.reveals.apply(this.queue.collectReveals());
    this.syncSpeech();
    void this.links.ensureTts();
  }

  /** The undo answered: the screen changes at once; the line is spoken unless a brain turn is the answer. */
  private onUndoResult(result: UndoSendResult): void {
    if (this.ended) return;
    const said: string[] = [];
    for (const event of result.events) {
      if (event.type === 'turn_done' || event.type === 'status') continue;
      if (event.type === 'speak' || event.type === 'assistant_text') {
        if (event.type === 'speak' || event.final) said.push(event.text);
        continue;
      }
      this.applyEvent(event, true);
    }
    this.trace('undo_result', { ok: result.ok, events: result.events.map((e) => e.type), spoken: result.spoken });
    this.undoLine = result.spoken || said.join(' ') || (result.ok ? UNDO_SEND_LINE : UNDO_SEND_LATE_LINE);
    this.sayUndoLine();
  }

  private sayUndoLine(): void {
    if (this.undoLine === null || this.undoReply === 'wait') return; // result not in yet, or the user is still talking
    const line = this.undoLine;
    const reply = this.undoReply;
    this.undoLine = null;
    this.undoReply = null;
    if (reply === 'say') this.say(line);
  }

  /** One event of the live turn: reducer first, then speech, then the state machine. */
  private applyEvent(event: UIEvent, muted: boolean): void {
    const now = performance.now();
    if (!muted) this.metrics.firstEvent(now);
    const next = this.opts.reducer.dispatch(event);
    const caption = next.lastCaption !== this.lastCaption ? next.lastCaption : null;
    this.lastCaption = next.lastCaption;
    this.trace('event', { event: event.type, muted, caption: caption?.key, text: 'text' in event ? event.text : undefined, final: event.type === 'assistant_text' ? event.final : undefined });
    switch (event.type) {
      case 'assistant_text': {
        if (muted || !caption) break;
        this.metrics.firstText(now);
        const meta: SpeechMeta = { kind: 'model', threadId: event.threadId };
        if (event.final) this.queue.pushFinal(caption.key, event.text, meta);
        else this.queue.pushDelta(caption.key, event.text, meta);
        break;
      }
      case 'speak': {
        if (muted) break;
        this.metrics.firstText(now);
        const meta: SpeechMeta = { kind: event.kind, threadId: event.ref?.threadId, earcon: event.earcon };
        // An ack may be sound only ('' text): it still needs its place in the speech (earcon, card change).
        const key = caption?.key ?? `speak-${++this.earconSeq}`;
        if (caption || event.earcon || event.kind === 'ack') this.queue.pushSpeak(key, event.text, meta);
        break;
      }
      case 'tool_started':
        if (!muted) this.queue.closeOpen();
        this.input({ type: 'toolStarted' });
        if (!muted && event.callId) this.filler.start(event.callId, event.spokenLabel, this.turnDecidedAt);
        break;
      case 'tool_finished':
        this.input({ type: 'toolFinished' });
        this.filler.finish(event.callId);
        break;
      case 'turn_metrics':
        this.lastServer = event.metrics;
        this.metrics.markReflex(event.metrics.path === 'reflex');
        this.publishTimings();
        break;
      case 'turn_done':
        this.filler.reset();
        if (!muted) this.queue.endTurn();
        break;
      case 'error':
        this.earcon('error');
        break;
      default:
        break;
    }
    // Publish the caption state in the same task as the transcript change: a new caption must
    // never be on screen (in full) before the store says how much of it has been spoken.
    this.reveals.apply(this.queue.collectReveals());
    this.opts.onEvent?.(event);
    this.syncSpeech();
  }

  private onTurnEnd(outcome: TurnOutcome, error?: string): void {
    if (outcome === 'aborted') {
      this.opts.reducer.update(settleInterruptedTurn);
    } else if (outcome === 'error') {
      const timedOut = error === TURN_TIMEOUT_ERROR && this.isLive();
      if (!timedOut) this.opts.reducer.dispatch({ type: 'error', text: error || 'The agent could not answer.' });
      this.opts.reducer.dispatch({ type: 'turn_done' });
      this.queue.endTurn();
      // A dead stream is said out loud: a silent "Thinking…" that never ends is the failure to avoid.
      if (timedOut) this.say(TURN_TIMEOUT_LINE);
    }
    this.trace('turn_end', { outcome, error });
    this.input({ type: 'turnEnded' });
    this.publishTimings();
  }

  /**
   * The voice connection died or was replaced: stop the audio of what it had not
   * finished (those sentences go to the next connection from their first word —
   * left playing, they would be heard twice) and pull the captions back with it.
   */
  private dropLostSpeech(lost: string[]): void {
    this.trace('tts_lost', { lost });
    if (lost.length) this.playback?.cancel(lost);
    this.reveals.apply(this.queue.collectReveals());
    this.syncSpeech();
  }

  /** Stop the agent NOW: audio first, then captions are cut, then the turn is aborted (or drained). */
  private interruptAgent(reason: InterruptReason): void {
    this.filler.reset();
    const result = this.queue.interrupt();
    this.trace('barge_in', { reason, cut: result.cut, spokenText: result.spokenText });
    this.playback?.stop(result.cancelled);
    this.runner.interrupt();
    if (result.cut) {
      this.pendingInterrupted = { spokenText: result.spokenText };
      this.metrics.markInterrupted();
    }
    this.reveals.apply(this.queue.collectReveals());
    this.syncSpeech();
    if (result.readCut) this.readCutListeners.forEach((fn) => fn(reason));
  }

  // ── playback graph: boundaries, cues, interruptions ────────────────────────

  private attachPlayback(playback: PcmPlayback): void {
    this.playback = playback;
    this.playbackCleanup.push(
      playback.onStarted(() => this.syncSpeech()),
      playback.onDrained(() => this.syncSpeech()),
      playback.onTrackStart(({ trackId, cut }) => {
        const meta = this.trackMeta.get(trackId);
        if (!meta) return;
        this.trackMeta.delete(trackId);
        const boundary: SpeechBoundary = { ...meta, cut };
        this.trace('boundary', { boundary: boundary.type, key: boundary.key, kind: boundary.kind, threadId: boundary.threadId, earcon: boundary.earcon, cut, trackId });
        this.boundaryListeners.forEach((fn) => fn(boundary));
      }),
      playback.onInterrupted((why) => this.handleOutputInterruption(why)),
    );
  }

  private rememberTrack(trackId: string, meta: Omit<SpeechBoundary, 'cut'>): void {
    this.trackMeta.set(trackId, meta);
    if (this.trackMeta.size > 64) this.trackMeta.delete(this.trackMeta.keys().next().value as string);
  }

  /** The queue reached an utterance break: earcon / silence / marker in the playback schedule. */
  private onCue(cue: SpeechCue): void {
    const trackId = `cue:${cue.id}`;
    const meta: Omit<SpeechBoundary, 'cut'> = { type: 'cue', key: cue.key, kind: cue.kind, threadId: cue.threadId, earcon: cue.earcon };
    this.trace('cue', { id: cue.id, key: cue.key, kind: cue.kind, threadId: cue.threadId, earcon: cue.earcon, gapMs: cue.gapMs });
    if (!this.playback) {
      // No audio graph (paused, text only): the screen still moves, now.
      this.boundaryListeners.forEach((fn) => fn({ ...meta, cut: false }));
      return;
    }
    const earcon = cue.earcon && this.opts.earcons?.() !== false ? cue.earcon : undefined;
    if (earcon) {
      this.lastEarcon = { name: earcon, at: performance.now() };
      this.lastSoundAt = performance.now();
    }
    // Rapid input (§7.1): the next intro waits until INTRO_HOLD_MS have passed without a tap or key.
    const sinceInput = performance.now() - this.lastInputAt;
    const gapMs = cue.kind === 'intro' && sinceInput < INTRO_HOLD_MS ? Math.max(cue.gapMs, INTRO_HOLD_MS - sinceInput) : cue.gapMs;
    this.rememberTrack(trackId, meta);
    this.playback.cue(trackId, { earcon, gapMs });
  }

  /**
   * The <audio> element was paused or the context interrupted (headphones out, a
   * call): agent speech stops as if interrupted; listeners (reading) keep their place.
   */
  private handleOutputInterruption(why: OutputInterruption): void {
    this.trace('output_interrupted', { why });
    if (this.queue.pending || this.wasAudible) this.interruptAgent('pause');
    this.outputListeners.forEach((fn) => fn(why));
  }

  // ── clock ──────────────────────────────────────────────────────────────────

  private tick(): void {
    if (this.duck.tick(performance.now()) === 'restore') this.restoreFromDuck('nothing admitted');
    this.queue.tick();
    const changes = this.queue.collectReveals();
    this.reveals.apply(changes);
    this.syncSpeech();
    if (changes.length || this.wasAudible) this.tracePlayback(changes);
    const stt = this.links.stt;
    if (stt?.setListening) stt.setListening(!this.wasAudible);
    if (!this.isLive()) return;
    // Speech is owed and no voice is connected (idle-closed socket, network drop): open one now.
    if (this.queue.pending && !this.links.tts?.ready) void this.links.ensureTts();
    if (this.wasAudible || this.queue.pending || this.runner.busy || this.turns.state === 'hearing') this.touch();
    const why = this.idle.due(performance.now());
    if (why) this.autoPause(why);
  }

  // ── auto-pause ─────────────────────────────────────────────────────────────

  private touch(): void {
    this.idle.touch(performance.now());
  }

  /** Same as the Pause button (mic and sockets closed, nothing billed), plus a line saying why. */
  private autoPause(reason: AutoPauseReason): void {
    const text = autoPauseNotice(reason, this.opts.prefs().idlePauseMs);
    this.trace('auto_pause', { reason });
    this.pause();
    this.trace('notice', { key: 'auto-pause', text });
    this.opts.reducer.dispatch({ type: 'notice', text });
  }

  private readonly onVisibility = (): void => {
    const now = performance.now();
    const hidden = document.visibilityState === 'hidden';
    // Timers are throttled in hidden tabs: coming back after the limit still counts.
    const why = !hidden && this.isLive() ? this.idle.due(now) : null;
    this.idle.setHidden(hidden, now);
    if (why === 'hidden') this.autoPause('hidden');
  };

  private tracePlayback(changes: ReadonlyArray<readonly [string, { chars: number; status: string }]>): void {
    if (this.trace === noTrace) return;
    this.trace('played', {
      playing: this.wasAudible,
      bufferedMs: Math.round(this.playback?.bufferedMs() ?? 0),
      reveals: Object.fromEntries(changes.map(([key, r]) => [key, { chars: r.chars, status: r.status }])),
      positions: this.queue.positions(),
    });
  }

  /** Pushes "is speech owed / is audio audible" into the state machine; safe to call any time. */
  private syncSpeech(): void {
    const audible = !!this.playback?.isPlaying() || !!this.links.tts?.clock?.isPlaying();
    if (audible !== this.wasAudible) {
      this.wasAudible = audible;
      this.capture?.setPlayback(audible);
      // The voice stopped (admitted barge-in, or it ended): the next one starts at full volume.
      if (!audible && this.duck.settled() === 'restore') this.restoreFromDuck(this.view.get().state === 'hearing' ? 'admitted' : 'audio ended');
      if (audible) {
        this.lastSoundAt = performance.now();
        this.metrics.firstAudio(performance.now());
        this.publishTimings();
      }
      this.trace(audible ? 'audio_started' : 'audio_stopped', {});
      this.applyMute();
    }
    this.input({ type: 'speech', pending: this.queue.pending, audible });
  }

  /**
   * Voice energy while the agent is audible (L17): the voice ducks to 25 % within
   * 150 ms, with no visual change; admitted words then stop it (turn manager), or
   * it comes back after DUCK_RESTORE_MS with nothing admitted.
   */
  private onVoiceOnset(onset: { rms: number; floor: number }): void {
    const enabled = this.opts.prefs().voiceInterrupt && !this.view.get().muted;
    if (this.duck.onset(performance.now(), { audible: this.wasAudible, enabled }) !== 'duck') return;
    this.playback?.duck();
    this.trace('duck', { rms: Math.round(onset.rms * 1000) / 1000, floor: Math.round(onset.floor * 1000) / 1000 });
  }

  /**
   * Audio-only (L19, §7.1): "I heard you" as a soft tick at the end of the user's
   * turn — only when nothing (an earcon, the reply) starts within TICK_WAIT_MS.
   */
  private armEndTick(): void {
    if (this.opts.context().attention !== 'eyes-free') return;
    if (this.endTickTimer) clearTimeout(this.endTickTimer);
    const heardAt = performance.now();
    this.endTickTimer = setTimeout(() => {
      this.endTickTimer = null;
      if (this.lastSoundAt < heardAt && !this.wasAudible && this.isLive()) this.earcon('tick');
    }, TICK_WAIT_MS);
  }

  private restoreFromDuck(why: string): void {
    this.playback?.restore();
    this.trace('duck_restore', { why });
  }

  /** The settings, with the session's speed over them. */
  private prefs(): VoicePrefs {
    const p = this.opts.prefs();
    return this.speedOverride === null ? p : { ...p, speed: this.speedOverride };
  }

  /** The mic sends silence when the user muted it, or while the agent talks with "Interrupt by voice" off. */
  private applyMute(): void {
    this.capture?.mute(this.view.get().muted || (this.wasAudible && !this.opts.prefs().voiceInterrupt));
  }

  private isLive(): boolean {
    const state = this.turns.state;
    return state !== 'idle' && state !== 'paused' && state !== 'error' && state !== 'connecting';
  }

  private publishTimings(): void {
    const client = this.metrics.current;
    if (!client) return;
    this.lastClient = client;
    this.view.set({ timings: formatTimings(client, this.lastServer) });
    this.trace('metrics', { client: { ...client }, server: this.lastServer });
  }

  // ── failures ───────────────────────────────────────────────────────────────

  private notice(key: string, text: string): void {
    if (this.notices.has(key)) return;
    this.notices.add(key);
    this.trace('notice', { key, text });
    this.opts.reducer.dispatch({ type: 'notice', text });
  }

  private fail(message: string): void {
    this.trace('fatal', { message });
    this.shutdown();
    this.view.set({ error: message });
    this.input({ type: 'fail' });
  }

  private shutdown(): void {
    this.startSeq += 1;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.focusTimer) clearTimeout(this.focusTimer);
    if (this.endTickTimer) clearTimeout(this.endTickTimer);
    this.tickTimer = null;
    this.focusTimer = null;
    this.endTickTimer = null;
    const result = this.queue.interrupt();
    this.playback?.stop(result.cancelled);
    // Paused mid-sentence: the next turn still tells the brain how far it got.
    if (result.cut) this.pendingInterrupted = { spokenText: result.spokenText };
    this.reveals.apply(this.queue.collectReveals());
    if (result.readCut) this.readCutListeners.forEach((fn) => fn('pause'));
    this.runner.abort();
    this.links.close();
    this.capture?.stop();
    this.capture = null;
    this.captureCleanup.splice(0).forEach((off) => off());
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    // The one invariant of pause and end: no microphone track outlives the session.
    const leaked = liveMicTracks();
    if (leaked > 0) {
      this.trace('mic_leak', { tracks: leaked });
      stopAllMicTracks();
    }
    this.guard.drop();
    this.undoReply = null;
    this.undoLine = null;
    this.wasAudible = false;
    this.levelListeners.forEach((fn) => fn(0));
  }
}
