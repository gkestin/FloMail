/**
 * C4 reading controller (docs/VOICE-UX.md §7.5–7.6, §9): the reader plays the server's plan as read
 * items, knows the place from the audio (reveals), keeps a marker when interrupted, resumes by
 * re-synthesis from the marked sentence, answers the local control words, reports its place.
 */
export async function run({ test, load, assert }) {
  const { Reader, readerCommand, BACK_TO_EMAIL, PARAGRAPH_RESUME_AFTER_MS } = await load('src/lib/voice/reader.ts');
  const { buildReadPlan } = await load('src/lib/agent/read-plan.ts');
  const { SpeechQueue } = await load('src/lib/voice/speech-queue.ts');

  const thread = {
    id: 't-maya',
    messages: [
      {
        id: 'm1',
        threadId: 't-maya',
        from: { name: 'Maya Chen', email: 'maya@x.edu' },
        to: [],
        subject: 'Lab',
        snippet: '',
        date: '2026-11-27T10:00:00Z',
        isRead: true,
        labels: ['INBOX'],
        body: 'Hi all,\n\nThe Thursday section moves to SC 304. The old room is being renovated.\n\nWriteups are due December 12th. Late ones lose ten percent.\n\nThanks,\nMaya',
      },
    ],
  };
  const plan = buildReadPlan(thread);

  /** The reader on a real SpeechQueue with a scripted voice: play(ms) advances the heard position. */
  function rig() {
    const spoken = [];
    let played = 0;
    const tl = { id: null };
    const tts = {
      provider: 'elevenlabs', ready: true, hasAlignment: false,
      beginUtterance(id) { tl.id = id; spoken.push(['begin', id]); },
      speak(text) { spoken.push(['speak', text]); },
      checkpoint() {}, endUtterance() { spoken.push(['end']); }, cancel() { spoken.push(['cancel']); }, close() {}, connect: async () => {}, on: () => () => {},
    };
    const state = { now: 0 };
    const queue = new SpeechQueue({ tts: () => tts, playedMs: (id) => (id === tl.id ? played : 0), now: () => state.now });
    const audio = {
      speak(items, o) {
        queue.beginTurn();
        if (o.lead) queue.pushSpeak(`${items[0].key}~lead`, o.lead, { kind: 'read', threadId: o.threadId });
        for (const it of items) queue.pushSpeak(it.key, it.text, { kind: 'read', threadId: o.threadId });
        queue.endTurn();
        played = 0;
        return true;
      },
      stop() {
        queue.interrupt();
      },
      reveal: (key) => queue.revealed(key) ?? undefined,
    };
    const reader = new Reader(plan, { audio, now: () => state.now });
    /** All fed audio arrives; `ms` of it has been heard (55 ms per character). */
    const play = (ms) => {
      const text = spoken.filter((c) => c[0] === 'speak').map((c) => `${c[1]} `).join('');
      queue.onAudio({ pcm: new Int16Array(0), sampleRate: 24000, utteranceId: tl.id }, text.length * 55);
      queue.onMark({ utteranceId: tl.id, chars: text.length, audioMs: text.length * 55 });
      played = ms;
      queue.tick();
    };
    return { reader, spoken, play, state, queue };
  }

  await test('reader: plays the plan from startAt as read items; the place follows the audio', () => {
    const r = rig();
    r.reader.start({ message: 0, block: 1, sentence: 0 });
    assert.equal(r.reader.snapshot.state, 'reading');
    assert.deepEqual(r.spoken.filter((c) => c[0] === 'speak').map((c) => c[1]).slice(0, 2), ['The Thursday section moves to SC 304.', 'The old room is being renovated.']);
    r.play(55 * 42); // well into the second sentence
    r.reader.tick();
    assert.deepEqual(r.reader.heardPlace(), { message: 0, block: 1, sentence: 1 });
    assert.ok(r.reader.speakingKey().endsWith(':0.1.1'));
    assert.deepEqual(r.reader.report().place, { message: 0, block: 1, sentence: 1 });
    assert.equal(r.reader.report().state, 'reading');
    assert.equal(r.reader.report().hash, plan.hash);
    // m5: the plan's selection and the message read go with the place
    assert.equal(r.reader.report().which, 'latest');
    assert.equal(r.reader.report().messageId, 'm1');
  });

  await test('reader: a barge-in cut keeps the interrupted sentence as the marker; resume re-synthesizes from it (with "Back to the email —")', () => {
    const r = rig();
    r.reader.start({ message: 0, block: 1, sentence: 0 });
    r.play(55 * 42);
    r.queue.interrupt();
    r.reader.cut('barge');
    const s = r.reader.snapshot;
    assert.deepEqual([s.state, s.pauseReason], ['paused', 'barge']);
    assert.deepEqual(s.marker, { message: 0, block: 1, sentence: 1 });
    const before = r.spoken.length;
    r.reader.resume({ lead: true });
    const texts = r.spoken.slice(before).filter((c) => c[0] === 'speak').map((c) => c[1]);
    assert.equal(texts[0], BACK_TO_EMAIL, 'the lead line is spoken first');
    assert.equal(texts[1], 'The old room is being renovated.', 'from the start of the marked sentence');
    assert.equal(r.reader.snapshot.marker, null);
  });

  await test('reader: a sentence heard to its end is not repeated on resume; after 5 min paused the paragraph restarts', () => {
    const r = rig();
    r.reader.start({ message: 0, block: 1, sentence: 0 });
    r.play(55 * 38.5); // just past the end of sentence 1 (38 chars + space)
    r.queue.interrupt();
    r.reader.cut('barge');
    assert.deepEqual(r.reader.snapshot.marker, { message: 0, block: 1, sentence: 1 });
    r.state.now = PARAGRAPH_RESUME_AFTER_MS + 1;
    const before = r.spoken.length;
    r.reader.resume();
    const firstNew = r.spoken.slice(before).find((c) => c[0] === 'speak');
    assert.equal(firstNew[1], 'The Thursday section moves to SC 304.', 'paused > 5 min: the paragraph');
  });

  await test('reader: repeat = previous sentence, skip = next paragraph, stop keeps the marker (ended), start over', () => {
    const r = rig();
    r.reader.start({ message: 0, block: 2, sentence: 1 });
    r.reader.repeat();
    assert.deepEqual(r.reader.snapshot.place, { message: 0, block: 2, sentence: 0 });
    r.reader.skipBlock();
    assert.deepEqual(r.reader.snapshot.place, { message: 0, block: 3, sentence: 0 });
    r.play(55 * 5);
    r.reader.stop();
    assert.equal(r.reader.snapshot.state, 'ended');
    assert.deepEqual(r.reader.snapshot.marker, { message: 0, block: 3, sentence: 0 });
    assert.equal(r.reader.report().state, 'ended');
    r.reader.command('restart', { current: 1, set: () => undefined });
    assert.deepEqual(r.reader.snapshot.place, { message: 0, block: 0, sentence: 0 });
  });

  await test('reader: the end of the plan ends the read ("End of message")', () => {
    const r = rig();
    r.reader.start({ message: 0, block: 3, sentence: 0 });
    r.play(1e6);
    r.queue.onUtteranceDone(r.spoken.find((c) => c[0] === 'begin')[1]);
    r.queue.tick();
    r.reader.tick();
    assert.deepEqual([r.reader.snapshot.state, r.reader.snapshot.finished], ['ended', true]);
  });

  await test('control words: wait / go on / repeat that / skip this part / faster / slower / stop / start over — anything else goes to the brain', () => {
    const cases = { 'Wait.': 'pause', 'hold on': 'pause', 'Go on.': 'resume', 'keep reading': 'resume', 'Repeat that.': 'repeat', 'Skip this part.': 'skip', 'Faster.': 'faster', 'slower please': 'slower', 'Stop.': 'stop', 'Start over.': 'restart' };
    for (const [text, cmd] of Object.entries(cases)) assert.equal(readerCommand(text), cmd, text);
    for (const text of ["Who's Dana?", 'Archive it.', 'Wait, who is that?', 'go on and archive it']) assert.equal(readerCommand(text), null, text);
    const r = rig();
    r.reader.start(null);
    let speed = 1;
    r.reader.command('faster', { current: 1, set: (v) => (speed = v) });
    assert.equal(speed, 1.2);
    r.reader.command('slower', { current: 1, set: (v) => (speed = v) });
    assert.equal(speed, 0.8);
  });

  await test('reader: no voice right now → paused at its place (marked), nothing lost', () => {
    const reader = new Reader(plan, { audio: { speak: () => false, stop: () => undefined, reveal: () => undefined }, now: () => 0 });
    reader.start({ message: 0, block: 2, sentence: 0 });
    assert.equal(reader.snapshot.state, 'paused');
    assert.deepEqual(reader.snapshot.marker, { message: 0, block: 2, sentence: 0 });
    assert.ok(reader.remainingSeconds(1) > 0);
  });
}
