/** S9 — the review fix round of the tools build (C0.2): races on pending items, refs, URLs, web queries, the tool-set switch. */
import path from 'node:path';
import { makeRunner } from './fixtures.mjs';

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, store, gmail, addThread, focusOn, toolsFixtures, replyDraft } = h;
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const sendCommit = await jiti.import(path.join(root, 'src/lib/agent/send-commit.ts'));
  const runFixture = makeRunner({ ...h, forgetPeople: people.forgetPeople });
  const until = async (cond, what) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(cond(), what);
  };
  void runFixture;
  void toolsFixtures;

  // ── B1: the reminder on a pending send never writes over a committer's claim ──
  await testAsync('S9 · B1: a reminder said while the send is being committed keeps the claim (undo says "too late", not "stopped") and goes on the thread directly', async () => {
    addThread('r9a', 'Parth Nikumbh <parth@example.edu>', 'Project', 'Can we meet Thursday?');
    const sid = 'voice:s9-b1';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Send it.', focusPatch: focusOn('r9a'), draftPatch: replyDraft('r9a'), voice: { attention: 'screen' } });
    assert.ok(doc(sid).pendingSend && !doc(sid).pendingSend.committing);
    store.delete('users/u1/followUps/r9a');
    let release;
    const gate = new Promise((r) => (release = r));
    gmail.hook = async (u, method) => (method === 'POST' && /\/drafts\/send$/.test(u) ? gate : undefined);
    const committing = sendCommit.commitPendingSend('u1', sid, { force: true, userEmail: 'greg@example.com' });
    try {
      await until(() => doc(sid).pendingSend?.committing === true, 'the committer claimed the send');
      const remind = await turn({ sessionId: sid, toolset: 'v2', userText: 'Remind me if he does not reply in two days.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_s9b1', name: 'mail_act', args: { action: 'follow_up', days: 2 } }] }]);
      assert.equal(doc(sid).pendingSend.committing, true, 'the claim survives the reminder');
      assert.equal(doc(sid).pendingSend.followUp, undefined, 'nothing rides on a send already claimed');
      assert.equal(remind.of('send_pending').length, 0);
      const direct = store.get('users/u1/followUps/r9a');
      assert.ok(direct && direct.label.startsWith('Reminder ') && Math.abs(direct.since - Date.now()) < 5000, 'set on the thread of the send, replies counted from now');
      const undo = await turn({ sessionId: sid, toolset: 'v2', userText: 'Undo.', voice: { attention: 'screen' } });
      assert.match(undo.of('speak').map((e) => e.text).join(' '), /Too late/);
      assert.equal(undo.of('send_cancelled').length, 0, 'never "Stopped" while Gmail sends');
      assert.equal(doc(sid).pendingSend.committing, true);
    } finally {
      release();
      gmail.hook = null;
    }
    assert.equal((await committing).status, 'sent');
    assert.equal(doc(sid).pendingSend, undefined);
    assert.ok(store.get('users/u1/followUps/r9a'), 'the reminder stands');
  });

  await testAsync('S9 · B1: removing the reminder while the send is claimed is refused (the claim stays); before the claim it removes only pendingSend.followUp', async () => {
    addThread('r9b', 'Parth Nikumbh <parth@example.edu>', 'Project', 'Can we meet Thursday?');
    const sid = 'voice:s9-b1b';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Send it.', focusPatch: focusOn('r9b'), draftPatch: replyDraft('r9b'), voice: { attention: 'screen' } });
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Remind me in three days if no reply.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_s9b2', name: 'mail_act', args: { action: 'follow_up', days: 3 } }] }]);
    const armed = doc(sid).pendingSend;
    assert.ok(armed.followUp);
    // The transaction refuses another send's id, and touches nothing else of the field.
    assert.equal((await sendCommit.setPendingSendFollowUp('u1', sid, 'some-other-draft', null)).outcome, 'gone');
    doc(sid).pendingSend.attempts = 2; // a field the reminder code does not own
    Object.assign(doc(sid).pendingSend, { committing: true, committingAt: Date.now() });
    assert.equal((await sendCommit.setPendingSendFollowUp('u1', sid, armed.draftId, null)).outcome, 'committing', 'never over a claim');
    const refused = await turn({ sessionId: sid, toolset: 'v2', userText: 'Undo.', voice: { attention: 'screen' } });
    assert.match(refused.of('speak').map((e) => e.text).join(' '), /Too late/);
    assert.deepEqual([doc(sid).pendingSend.committing, !!doc(sid).pendingSend.followUp], [true, true], 'the claim and its reminder stay');
    Object.assign(doc(sid).pendingSend, { committing: false, committingAt: undefined });
    const removed = await turn({ sessionId: sid, toolset: 'v2', userText: 'Undo.', voice: { attention: 'screen' } });
    assert.match(removed.of('speak').map((e) => e.text).join(' '), /Removed the reminder/);
    assert.deepEqual([doc(sid).pendingSend.followUp, doc(sid).pendingSend.attempts, doc(sid).pendingSend.draftId], [undefined, 2, armed.draftId]);
    await sendCommit.undoPendingSend('u1', sid, { userEmail: 'greg@example.com' });
  });

  await testAsync('S9 · B1: a commit and a reminder at the same moment — the reminder is never lost and the claim never wiped', async () => {
    for (const [i, first] of ['commit', 'remind'].entries()) {
      const id = `r9c${i}`;
      addThread(id, 'Parth Nikumbh <parth@example.edu>', 'Project', 'Can we meet Thursday?');
      const sid = `voice:s9-b1c${i}`;
      await turn({ sessionId: sid, toolset: 'v2', userText: 'Send it.', focusPatch: focusOn(id), draftPatch: replyDraft(id), voice: { attention: 'screen' } });
      store.delete(`users/u1/followUps/${id}`);
      const commit = () => sendCommit.commitPendingSend('u1', sid, { force: true, userEmail: 'greg@example.com' });
      const remind = () => turn({ sessionId: sid, toolset: 'v2', userText: 'Remind me in two days if no reply.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: `toolu_s9c${i}`, name: 'mail_act', args: { action: 'follow_up', days: 2 } }] }]);
      const [a] = first === 'commit' ? await Promise.all([commit(), remind()]) : (await Promise.all([remind(), commit()])).reverse();
      assert.equal(a.status, 'sent', first);
      assert.equal(doc(sid).pendingSend, undefined, first);
      assert.ok(store.get(`users/u1/followUps/${id}`)?.label?.startsWith('Reminder '), `${first}: the reminder was written once`);
    }
  });
}
