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
import type { UIEvent } from '@/lib/agent/types';
import { commitLiveUser, dropLiveUser, setLiveUser, settleInterruptedTurn, type AgentViewState, type CaptionRef } from '@/lib/agent/view-model';
import { profileFor } from './assembler';
import { getVoiceAudioContext, resumeAudio } from './audio-context';
import { MicCapture } from './capture';
import type { ClientTurnMetrics, ServerTurnMetrics, SttProviderId, TtsProviderId, VoiceGrants, VoiceTokenRequest, VoiceTurnEvent } from './contract';
import { ProviderLinks } from './links';
import { TurnMetricsRecorder, formatTimings } from './metrics';
import { pcmDurationMs } from './pcm';
import { PcmPlayback } from './playback';
import { GrantBroker, type VoicePrefs } from './providers';
import { SpeechQueue } from './speech-queue';
import { RevealStore, Store } from './store';
import { webSpeechSttSupported } from './stt/webspeech';
import { noTrace, type TraceFn } from './trace';
import { TurnManager, type InterruptReason, type TurnEffect, type TurnInput, type VoiceState } from './turn-manager';
import { TurnRunner, type TurnOutcome } from './turn-runner';
import { webSpeechTtsSupported } from './tts/webspeech';

export interface VoiceTransport {
  fetchGrants(request: VoiceTokenRequest): Promise<VoiceGrants>;
  streamTurn(request: TurnRequest, signal: AbortSignal): AsyncIterable<UIEvent>;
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
  trace?: TraceFn;
  audio?: { context?: () => AudioContext; elementRoute?: boolean; workletUrl?: string };
}

export interface VoiceView {
  state: VoiceState;
  error: string | null;
  /** The browser wants a tap before audio can start (iOS). */
  needsGesture: boolean;
  stt: SttProviderId | null;
  tts: TtsProviderId | null;
  /** "heard→sent 40 ms · first event 310 ms · …" for the last turn. */
  timings: string | null;
}

const TICK_MS = 60;
/** A tool that was running when the user interrupted gets this long to report before the next turn goes out. */
const SETTLE_MS = 1200;
const FOCUS_DEBOUNCE_MS = 250;
const newId = (): string => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

export class VoiceEngine {
  readonly view = new Store<VoiceView>({ state: 'idle', error: null, needsGesture: false, stt: null, tts: null, timings: null });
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
  private sendChain: Promise<void> = Promise.resolve();
  private wasAudible = false;

  constructor(private readonly opts: VoiceEngineOptions) {
    this.trace = opts.trace ?? noTrace;
    const now = (): number => performance.now();
    this.queue = new SpeechQueue({
      tts: () => this.links.tts,
      playedMs: (id) => Math.max(this.playback?.playedMs(id) ?? 0, this.links.tts?.clock?.playedMs(id) ?? 0),
      now,
      speed: () => this.opts.prefs().speed,
      onFeed: (utteranceId, text) => this.trace('tts_feed', { utteranceId, text }),
      onStall: (utteranceId) => {
        this.trace('tts_stall', { utteranceId });
        this.links.ttsStalled();
      },
    });
    this.turns = new TurnManager({ now, recentAgentWords: () => this.queue.recentWords() }, { profile: profileFor('deepgram-flux'), voiceInterrupt: opts.prefs().voiceInterrupt });
    this.runner = new TurnRunner({
      streamTurn: (request, signal) => opts.transport.streamTurn(request, signal),
      apply: (event, info) => this.applyEvent(event, info.muted),
      onStart: () => {
        this.metrics.requestSent(now());
        this.input({ type: 'turnStarted' });
      },
      onEnd: (_turn, outcome, error) => this.onTurnEnd(outcome, error),
    });
    this.broker = new GrantBroker({
      fetchGrants: (request) => opts.transport.fetchGrants(request),
      sessionId: opts.sessionId,
      prefs: () => opts.prefs(),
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
        ttsLost: () => this.queue.onTtsLost(),
        ttsReady: (provider, grant) => {
          const vendorSpeed = grant.provider === 'webspeech' ? opts.prefs().speed : (grant.speed ?? 1);
          this.playback?.setRate(opts.prefs().speed / vendorSpeed);
          if (this.view.get().tts !== provider) this.queue.resetRate();
          this.queue.setSilent(false);
          this.view.set({ tts: provider });
          this.metrics.setTtsProvider(provider);
          this.queue.tick();
        },
        ttsSilent: () => {
          this.queue.setSilent(true);
          this.view.set({ tts: null });
          this.notice('tts:none', "No voice is available right now — replies are shown as text.");
        },
        notice: (key, text) => this.notice(key, text),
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
      const ctx = (this.opts.audio?.context ?? getVoiceAudioContext)();
      this.ctx = ctx;
      const running = await resumeAudio(ctx);
      if (stale()) return;
      if (!running) {
        this.view.set({ needsGesture: true });
        this.input({ type: 'end' });
        return;
      }
      if (!this.playback) {
        this.playback = new PcmPlayback(ctx, { elementRoute: this.opts.audio?.elementRoute });
        this.playback.onStarted(() => this.syncSpeech());
        this.playback.onDrained(() => this.syncSpeech());
      }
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
    void this.ctx?.suspend().catch(() => undefined);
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
    this.playback?.dispose();
    this.playback = null;
  }

  onLevel(fn: (level: number) => void): () => void {
    this.levelListeners.add(fn);
    return () => this.levelListeners.delete(fn);
  }

  /** Point-in-time audio positions (dev harness: captions are checked against the playback clock). */
  debug(): { positions: ReturnType<SpeechQueue['positions']>; playing: boolean } {
    return { positions: this.queue.positions(), playing: this.wasAudible };
  }

  // ── user actions ───────────────────────────────────────────────────────────

  /** The big mic button: start / resume / send now / interrupt, depending on the state. */
  tap(): void {
    const state = this.turns.state;
    // iOS suspended the context (call, Siri, background): this tap is the gesture that brings it back.
    if (this.view.get().needsGesture && this.ctx && state !== 'idle') void this.ctx.resume().catch(() => undefined);
    this.playback?.unlock();
    if (state === 'idle' || state === 'error') void this.start();
    else if (state === 'paused') void this.resume();
    else this.input({ type: 'tap' });
  }

  /** A typed turn: same brain, same stream; the reply is spoken. */
  sendText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.interruptAgent('typed');
    // Not connected (paused / mic blocked): the reply is text only.
    if (!this.isLive()) this.queue.setSilent(true);
    this.opts.reducer.update((s) => commitLiveUser(dropLiveUser(s), trimmed));
    this.trace('final', { text: trimmed, send: true, source: 'typed' });
    this.speechStartAt = undefined;
    this.lastSpeechAt = undefined;
    this.sendTurn({ text: trimmed });
  }

  /** First keystroke in the text box: the agent stops talking. */
  typing(): void {
    if (this.queue.pending || this.wasAudible) this.interruptAgent('typed');
  }

  /** The user opened another thread by hand: the brain introduces it. */
  focusChanged(): void {
    if (this.focusTimer) clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => {
      this.focusTimer = null;
      if (this.ended || !this.isLive()) return;
      this.interruptAgent('navigate');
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
    this.input({ type: 'sttInterim', text });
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
          this.opts.reducer.update((s) => setLiveUser(s, effect.text));
          this.trace('interim', { text: effect.text });
          break;
        case 'userFinal':
          // Commit the bubble first; the request below carries exactly this string.
          this.opts.reducer.update((s) => commitLiveUser(s, effect.text));
          this.trace('final', { text: effect.text, send: effect.send, source: 'voice' });
          if (effect.send) this.sendTurn({ text: effect.text });
          break;
        case 'userDiscard':
          this.opts.reducer.update(dropLiveUser);
          this.trace('discard', { reason: effect.reason });
          break;
        case 'forceEndOfTurn':
          this.links.stt?.forceEndOfTurn();
          break;
        case 'ignored':
          this.trace('ignored', { reason: effect.reason, text: effect.text });
          break;
        case 'state': {
          // Effects of this batch may have re-entered the state machine (a turn started, audio stopped):
          // the machine's current state is the truth, not the value computed when the batch was built.
          const state = this.turns.state;
          if (state === this.view.get().state) break;
          this.view.set({ state });
          this.trace('state', { state });
          if (state === 'hearing') {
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

  private sendTurn(what: { text?: string; event?: VoiceTurnEvent }): void {
    const decidedAt = performance.now();
    const speechStartAt = this.speechStartAt;
    const lastSpeechAt = this.lastSpeechAt;
    this.speechStartAt = undefined;
    this.lastSpeechAt = undefined;
    const go = (): void => {
      if (this.ended) return;
      const previous = this.metrics.current ?? this.lastClient;
      const turnId = newId();
      const view = this.view.get();
      this.metrics.begin({ turnId, sttProvider: view.stt ?? 'webspeech', ttsProvider: view.tts ?? 'webspeech', endOfTurnAt: decidedAt, speechStartAt, lastSpeechAt });
      const ctx = this.opts.context();
      const request: TurnRequest = {
        sessionId: this.opts.sessionId,
        mode: 'voice',
        tz: ctx.tz,
        modelId: ctx.modelId,
        focus: ctx.focus,
        draft: ctx.draft,
        voice: { turnId, reflex: this.opts.prefs().reflex },
      };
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
    if (!this.runner.busy) {
      this.sendChain = Promise.resolve();
      go();
      return;
    }
    this.sendChain = this.sendChain.then(() => this.runner.whenIdle(SETTLE_MS)).then(go);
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
      case 'assistant_text':
        if (muted || !caption) break;
        this.metrics.firstText(now);
        if (event.final) this.queue.pushFinal(caption.key, event.text);
        else this.queue.pushDelta(caption.key, event.text);
        break;
      case 'speak':
        if (muted || !caption) break;
        this.metrics.firstText(now);
        this.queue.pushSpeak(caption.key, event.text);
        break;
      case 'tool_started':
        if (!muted) this.queue.closeOpen();
        this.input({ type: 'toolStarted' });
        break;
      case 'tool_finished':
        this.input({ type: 'toolFinished' });
        break;
      case 'turn_metrics':
        this.lastServer = event.metrics;
        this.metrics.markReflex(event.metrics.path === 'reflex');
        this.publishTimings();
        break;
      case 'turn_done':
        if (!muted) this.queue.endTurn();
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
      this.opts.reducer.dispatch({ type: 'error', text: error || 'The agent could not answer.' });
      this.opts.reducer.dispatch({ type: 'turn_done' });
      this.queue.endTurn();
    }
    this.trace('turn_end', { outcome, error });
    this.input({ type: 'turnEnded' });
    this.publishTimings();
  }

  /** Stop the agent NOW: audio first, then captions are cut, then the turn is aborted (or drained). */
  private interruptAgent(reason: InterruptReason): void {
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
  }

  // ── clock ──────────────────────────────────────────────────────────────────

  private tick(): void {
    this.queue.tick();
    const changes = this.queue.collectReveals();
    this.reveals.apply(changes);
    this.syncSpeech();
    if (changes.length || this.wasAudible) this.tracePlayback(changes);
    const stt = this.links.stt;
    if (stt?.setListening) stt.setListening(!this.wasAudible);
  }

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
      if (audible) {
        this.metrics.firstAudio(performance.now());
        this.publishTimings();
      }
      this.trace(audible ? 'audio_started' : 'audio_stopped', {});
      // "Interrupt by voice" off: the mic sends silence while the agent talks (tap to interrupt).
      if (!this.opts.prefs().voiceInterrupt) this.capture?.mute(audible);
    }
    this.input({ type: 'speech', pending: this.queue.pending, audible });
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
    this.tickTimer = null;
    this.focusTimer = null;
    const result = this.queue.interrupt();
    this.playback?.stop(result.cancelled);
    // Paused mid-sentence: the next turn still tells the brain how far it got.
    if (result.cut) this.pendingInterrupted = { spokenText: result.spokenText };
    this.reveals.apply(this.queue.collectReveals());
    this.runner.abort();
    this.links.close();
    this.capture?.stop();
    this.capture = null;
    this.captureCleanup.splice(0).forEach((off) => off());
    this.wasAudible = false;
    this.levelListeners.forEach((fn) => fn(0));
  }
}
