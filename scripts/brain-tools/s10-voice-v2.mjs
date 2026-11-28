/** S10 — voice mode v2 (docs/VOICE-UX-V2.md §10–12): intro / ack purposes, lane notes, short-email reads, triage summaries with pointers, "where does it say that?", AI-added draft phrases. */
import path from 'node:path';
import { makeRunner } from './fixtures.mjs';

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, store, gmail, addThread, focusOn, replyDraft, toolsFixtures } = h;
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const runFixture = makeRunner({ ...h, forgetPeople: people.forgetPeople });
  const { fetchThread } = await jiti.import(path.join(root, 'src/lib/gmail.ts'));
  const notes = await jiti.import(path.join(root, 'src/lib/agent/notes.ts'));
  const loop = await jiti.import(path.join(root, 'src/lib/agent/loop.ts'));
  void store;
  void replyDraft;

  // ── 1 / 6: tool_finished.note and assistant_text.purpose ──
  test('S10 · notes: the change in a few words ("Tuesday → Wednesday", added / removed, rewritten); drafted / updated', () => {
    assert.equal(notes.diffPhrase('See you Tuesday at two.', 'See you Wednesday at two.'), 'Tuesday → Wednesday');
    assert.equal(notes.diffPhrase('Thanks, that works.', 'Thanks, that works. See you then.'), 'added “See you then”');
    assert.equal(notes.diffPhrase('Monday and Friday work.', 'Monday work.'), 'removed “and Friday”');
    assert.equal(notes.diffPhrase('a b c d e f g h i j k l', 'z y x w v u t s r q p o'), 'rewritten');
    assert.equal(notes.diffPhrase('Same text.', 'Same  text.'), null);
    assert.equal(notes.diffPhrase('Meet at the north entrance of the building', 'Meet at the big south side door of the hall building'), 'north entrance of the → big south side …');
    const name = (a) => ({ 'maya@example.edu': 'Maya', 'dana@corp.com': 'Dana' })[a] ?? a.split('@')[0];
    assert.equal(notes.draftedNote({ type: 'reply', to: ['maya@example.edu'] }, name), 'Drafted a reply to Maya');
    assert.equal(notes.draftedNote({ type: 'new', to: ['maya@example.edu', 'dana@corp.com'] }, name), 'Drafted an email to Maya and Dana');
    assert.equal(notes.draftedNote({ type: 'forward', to: ['a@x', 'b@x', 'c@x'] }, name), 'Drafted a forward to 3 people');
    const d = { type: 'reply', to: ['maya@example.edu'], subject: 'Re: x', body: 'See you Tuesday.' };
    assert.equal(notes.updatedNote(d, { ...d, body: 'See you Wednesday.' }, name), 'Updated the draft · Tuesday → Wednesday');
    assert.equal(notes.updatedNote(d, { ...d, to: ['dana@corp.com'] }, name), 'Updated the draft · to Dana');
    assert.equal(notes.updatedNote(d, { ...d, cc: ['dana@corp.com'] }, name), 'Updated the draft · copying Dana');
  });

  await testAsync('S10 · a draft revised by voice: tool_finished.note "Updated the draft · Tuesday → Wednesday" (never the text)', async () => {
    addThread('v10d', 'Maya Chen <maya@example.edu>', 'Meeting', 'Can we meet this week?');
    const sid = 'voice:s10-note';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Reply that Tuesday works.', focusPatch: focusOn('v10d'), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_v10a', name: 'draft', args: { action: 'reply', body: 'Hi Maya,\n\nTuesday works.\n\nBest,\nGreg' } }] }, { text: 'Drafted.' }]);
    const t = await turn({ sessionId: sid, toolset: 'v2', userText: 'Make it Wednesday.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_v10b', name: 'draft', args: { action: 'revise', body: 'Hi Maya,\n\nWednesday works.\n\nBest,\nGreg' } }] }, { text: 'Changed it to Wednesday — send it?' }]);
    assert.deepEqual(t.of('tool_finished').map((e) => e.note), ['Updated the draft · Tuesday → Wednesday']);
  });

  test('S10 · isShortAck: ≤ 6 words and no question', () => {
    for (const x of ['Done.', 'Starred it.', 'Okay, archived the email for you.']) assert.equal(loop.isShortAck(x), x.split(' ').length <= 6, x);
    assert.equal(loop.isShortAck('Done — anything else?'), false);
    assert.equal(loop.isShortAck(''), false);
  });

  await testAsync('S10 · purpose: short model words after an action are an ack (deltas provisional, the final decides); a question or a long answer is not; read-only calls do not make an action turn', async () => {
    addThread('v10a', 'Dana Wu <dana@corp.com>', 'Numbers', 'The numbers are in.');
    const sid = 'voice:s10-ack';
    const ack = await turn({ sessionId: sid, toolset: 'v2', userText: 'Star it.', focusPatch: focusOn('v10a'), voice: { attention: 'screen', reflex: false } }, [{ toolCalls: [{ id: 'toolu_v10c', name: 'mail_act', args: { action: 'star', more: true } }] }, { text: 'Starred.' }]);
    assert.deepEqual(ack.of('assistant_text').map((e) => [e.final, e.purpose]), [[false, 'ack'], [true, 'ack']]);
    const asked = await turn({ sessionId: sid, toolset: 'v2', userText: 'Unstar it.', voice: { attention: 'screen', reflex: false } }, [{ toolCalls: [{ id: 'toolu_v10d', name: 'mail_act', args: { action: 'unstar', more: true } }] }, { text: 'Unstarred — want me to archive it?' }]);
    assert.deepEqual(asked.of('assistant_text').map((e) => e.purpose), [undefined, undefined]);
    const read = await turn({ sessionId: sid, toolset: 'v2', userText: 'What does it say?', voice: { attention: 'screen', reflex: false } }, [{ toolCalls: [{ id: 'toolu_v10e', name: 'get_email', args: {} }] }, { text: 'The numbers are in.' }]);
    assert.deepEqual(read.of('assistant_text').map((e) => e.purpose), [undefined, undefined], 'nothing changed: an answer');
  });

  // ── 2: a short email's intro is the email read (v2 screen) ──
  await testAsync('S10 · introReadOf: "From Parth — <the body verbatim>" → the read plan of the latest message with the lead; a gist, a long email or another line → none', async () => {
    addThread('v10s', 'Parth Nikumbh <parth@example.edu>', 'Project', 'Can we meet Thursday about my project?');
    addThread('v10l', 'Maya Chen <maya@example.edu>', 'Lab', Array.from({ length: 80 }, (_, i) => `word${i}`).join(' '));
    const short = await fetchThread('tok', 'v10s');
    const long = await fetchThread('tok', 'v10l');
    const read = loop.introReadOf(short, 'greg@example.com', 'From Parth Nikumbh — Can we meet Thursday about my project?');
    assert.deepEqual([read.lead, read.plan.threadId, read.plan.which, read.startAt], ['From Parth Nikumbh —', 'v10s', 'latest', { message: 0, block: 0, sentence: 0 }]);
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'Next, from Parth Nikumbh — Can we meet Thursday about my project?').lead, 'Next, from Parth Nikumbh —');
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'Can we meet Thursday about my project?').lead, undefined, 'intros "short": no prefix, no lead');
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'From Parth Nikumbh — wants to meet Thursday.'), null, 'a gist is a summary, not the email');
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'Ready when you are.'), null);
    assert.equal(loop.introReadOf(long, 'greg@example.com', `From Maya Chen — ${long.messages[0].body}`), null, '> 60 words');
  });

  for (const f of toolsFixtures.filter((x) => x.milestone === 'S10')) {
    await testAsync(`S10 · contract fixture "${f.name}": the real loop emits the contract's events`, async () => {
      const out = await runFixture(f, { file: f.file });
      if (f.name === 'tools-v2-short-intro') {
        assert.ok(out.every((events) => !events.some((e) => e.type === 'speak' && e.kind === 'intro')), 'no speak intro holding the body');
        const cursor = store.get('users/ufx/agentSessions/voice:fx-v2-short').readCursor;
        assert.deepEqual([cursor.threadId, cursor.state], ['fx-bob', 'reading'], 'the read cursor follows the intro read');
      }
    });
  }

  await testAsync('S10 · without voice.ui "v2" (the v1 screen) a short email keeps its speak intro', async () => {
    addThread('v10v', 'Bob Stone <bob@corp.com>', 'Lunch', 'Lunch on Friday?');
    const t = await turn({ sessionId: 'voice:s10-v1', toolset: 'v2', event: 'open', focusPatch: focusOn('v10v'), voice: { attention: 'screen' } });
    assert.deepEqual([t.of('reading').length, t.of('speak').map((e) => [e.kind, e.text])], [0, [['intro', 'From Bob Stone — Lunch on Friday?']]]);
  });
}
