/** S6 — labels (existing only), mark read / unread, VIPs, follow-ups (incl. riding on a pending send). */
import path from 'node:path';
import { makeRunner } from './fixtures.mjs';

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, store, gmail, addThread, focusOn, toolsFixtures, replyDraft } = h;
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const filing = await jiti.import(path.join(root, 'src/lib/agent/tools/filing.ts'));
  const followUps = await jiti.import(path.join(root, 'src/lib/agent/follow-ups.ts'));
  const sendCommit = await jiti.import(path.join(root, 'src/lib/agent/send-commit.ts'));
  const { runFollowUpsJob } = await jiti.import(path.join(root, 'src/lib/server/jobs/follow-ups.ts'));
  const runFixture = makeRunner({ ...h, forgetPeople: people.forgetPeople });

  test('S6 · labels: the user\'s own, matched by name, leaf, words or a near spelling; two equally good → ask; none → no creation', () => {
    const labels = [{ id: 'L1', name: 'Physics 101' }, { id: 'L2', name: 'Physics 201' }, { id: 'L3', name: 'Receipts' }, { id: 'L4', name: 'Work/Clients' }, { id: 'L5', name: 'FloMail/Snoozed' }, { id: 'INBOX', name: 'INBOX', type: 'system' }];
    const mine = filing.userLabels(labels);
    assert.deepEqual(mine.map((l) => l.id), ['L1', 'L2', 'L3', 'L4']);
    assert.equal(filing.matchLabel('physics 101', mine).label.id, 'L1');
    assert.deepEqual(filing.matchLabel('physics', mine).ambiguous.map((l) => l.id), ['L1', 'L2']);
    assert.equal(filing.matchLabel('receipt', mine).label.id, 'L3');
    assert.equal(filing.matchLabel('reciepts', mine).label.id, 'L3', 'a near spelling');
    assert.equal(filing.matchLabel('clients', mine).label.id, 'L4', 'the leaf of a nested label');
    assert.deepEqual(filing.matchLabel('travel', mine), {});
  });

  test('S6 · follow-up rules: due in N days rounded up to the hour, said in the user\'s zone; a reply = later, not from the user, not automated', () => {
    const now = Date.parse('2026-11-27T15:38:00Z');
    assert.equal(new Date(followUps.followUpDue(now, 3)).toISOString(), '2026-11-30T16:00:00.000Z');
    assert.deepEqual(followUps.dueWords(Date.parse('2026-11-30T16:00:00Z'), 'America/New_York'), { day: 'Monday', time: '11 AM' });
    const msg = (email, date, extra = {}) => ({ id: email + date, threadId: 't', from: { email }, to: [], cc: [], subject: '', snippet: '', date, labelIds: [], ...extra });
    const since = 1000;
    assert.equal(followUps.hasReply({ messages: [msg('greg@example.com', 900), msg('parth@example.edu', 1500)] }, 'greg@example.com', since), true);
    assert.equal(followUps.hasReply({ messages: [msg('parth@example.edu', 500), msg('greg@example.com', 1000)] }, 'greg@example.com', since), false, 'only later messages');
    assert.equal(followUps.hasReply({ messages: [msg('greg@example.com', 1200)] }, 'greg@example.com', since), false, 'not the user\'s own');
    assert.equal(followUps.hasReply({ messages: [msg('noreply@uni.edu', 1500)] }, 'greg@example.com', since), false, 'not an automated reply');
    assert.equal(followUps.hasReply({ messages: [msg('parth@example.edu', 1500, { autoSubmitted: 'auto-replied' })] }, 'greg@example.com', since), false, 'not an out-of-office');
  });

  for (const f of toolsFixtures.filter((x) => x.milestone === 'S6')) {
    await testAsync(`S6 · contract fixture "${f.name}": the real loop emits the contract's events`, async () => {
      await runFixture(f, { file: f.file });
      if (f.name === 'tools-follow-up') assert.equal(store.get('users/ufx/followUps/fx-sent'), undefined, 'the undo deleted the reminder');
    });
  }

  await testAsync('S6 · a reminder on a pending send is written by the committer once the email is out (since = the send); cancelling the send cancels it', async () => {
    addThread('f6a', 'Parth Nikumbh <parth@example.edu>', 'Project', 'Can we meet Thursday?');
    const sid = 'voice:s6-commit';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Send it.', focusPatch: focusOn('f6a'), draftPatch: replyDraft('f6a'), voice: { attention: 'screen' } });
    await turn({ sessionId: sid, toolset: 'v2', userText: 'And remind me if he does not reply in two days.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_f6a', name: 'mail_act', args: { action: 'follow_up', days: 2 } }] }]);
    assert.equal(doc(sid).pendingSend.followUp.label.startsWith('Reminder '), true);
    store.delete('users/u1/followUps/f6a');
    const out = await sendCommit.commitPendingSend('u1', sid, { force: true, userEmail: 'greg@example.com' });
    assert.equal(out.status, 'sent');
    const written = store.get('users/u1/followUps/f6a');
    assert.ok(written && written.dueAt > Date.now() && written.label.startsWith('Reminder '), 'written once the email is out');
    assert.ok(Math.abs(written.since - Date.now()) < 5000);
    // cancelled send: no reminder
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Send it.', draftPatch: replyDraft('f6a'), voice: { attention: 'screen' } });
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Remind me in a week if no reply.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_f6b', name: 'mail_act', args: { action: 'follow_up', days: 7 } }] }]);
    store.delete('users/u1/followUps/f6a');
    await sendCommit.undoPendingSend('u1', sid, { userEmail: 'greg@example.com' });
    assert.equal(doc(sid).pendingSend, undefined);
    assert.equal(store.get('users/u1/followUps/f6a'), undefined);
  });

  await testAsync('S6 · the follow-ups job: no reply → back to the inbox with FloMail/No reply; a reply → just gone; a newer reminder replaces the older ("Moved the reminder")', async () => {
    const now = Date.now();
    const meta = (id, messages) => ({ id, subject: 's', snippet: '', messages, labelIds: [], lastMessageAt: now });
    const m = (email, date) => ({ id: `${email}${date}`, threadId: 'x', from: { email }, to: [], cc: [], subject: '', snippet: '', date, labelIds: [] });
    store.set('users/u7/followUps/n1', { threadId: 'n1', dueAt: now - 1, since: now - 5000, label: 'Reminder', createdAt: now - 9000 });
    store.set('users/u7/followUps/r1', { threadId: 'r1', dueAt: now - 1, since: now - 5000, label: 'Reminder', createdAt: now - 9000 });
    store.set('users/u7/followUps/later', { threadId: 'later', dueAt: now + 60_000, since: now, label: 'Reminder', createdAt: now });
    const modified = [];
    const backend = { threadHeaders: async ([id]) => [id === 'r1' ? meta(id, [m('greg@example.com', now - 5000), m('parth@example.edu', now - 100)]) : meta(id, [m('greg@example.com', now - 5000)])], modify: async (id, change) => modified.push([id, change]) };
    const out = await runFollowUpsJob(now, { backendFor: async () => backend, userEmailOf: async () => 'greg@example.com', noReplyLabelOf: async () => 'Label_noreply' });
    assert.deepEqual([out.scanned, out.replied, out.resurfaced], [2, 1, 1]);
    assert.deepEqual(modified, [['n1', { add: ['INBOX', 'Label_noreply'] }]]);
    assert.deepEqual([store.has('users/u7/followUps/n1'), store.has('users/u7/followUps/r1'), store.has('users/u7/followUps/later')], [false, false, true]);
    // a second reminder on the same thread replaces the first and says so
    addThread('f6c', 'Dana Wu <dana@corp.com>', 'Numbers', 'Numbers?');
    const sid = 'voice:s6-move';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Remind me in three days if no reply.', focusPatch: focusOn('f6c'), voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_f6c', name: 'mail_act', args: { action: 'follow_up', days: 3 } }] }]);
    const moved = await turn({ sessionId: sid, toolset: 'v2', userText: 'Actually make that a week.', voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_f6d', name: 'mail_act', args: { action: 'follow_up', days: 7 } }] }]);
    assert.match(moved.of('speak')[0].text, /^Moved the reminder to \w+day at /);
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Undo.', voice: { attention: 'eyes-free' } });
    assert.ok(Math.abs(store.get('users/u1/followUps/f6c').dueAt - followUps.followUpDue(Date.now(), 3)) < 3_700_000, 'undo restores the earlier reminder');
  });

  await testAsync('S6 · mark read / unread (undoable), "file it under" = label + archive (the card leaves), VIP on → brief ranking, VIP list', async () => {
    addThread('f6e', 'Dana Wu <dana@corp.com>', 'Numbers', 'Numbers?');
    addThread('f6f', 'Bob Stone <bob@corp.com>', 'Lunch', 'Lunch?');
    gmail.threads.get('f6e').messages[0].labelIds = ['INBOX', 'UNREAD'];
    const sid = 'voice:s6-misc';
    await turn({ sessionId: sid, event: 'open', toolset: 'v2', focusPatch: focusOn('f6e', ['f6e', 'f6f']), voice: { attention: 'screen' } });
    const read = await turn({ sessionId: sid, toolset: 'v2', userText: 'Mark it as read.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_f6e', name: 'mail_act', args: { action: 'mark_read' } }] }]);
    assert.deepEqual(read.of('action').map((e) => e.action), ['mark_read']);
    assert.ok(!gmail.threads.get('f6e').messages[0].labelIds.includes('UNREAD'));
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Undo.', voice: { attention: 'screen' } });
    assert.ok(gmail.threads.get('f6e').messages[0].labelIds.includes('UNREAD'));
    gmail.labels = [{ id: 'Label_rcpt', name: 'Receipts' }];
    const file = await turn({ sessionId: sid, toolset: 'v2', userText: 'File it under receipts.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_f6f', name: 'mail_act', args: { action: 'label', label: 'receipts', also_archive: true } }] }]);
    assert.deepEqual(gmail.threads.get('f6e').messages[0].labelIds.sort(), ['Label_rcpt', 'UNREAD']);
    assert.deepEqual([file.of('action')[0].action, doc(sid).focus.threadId], ['label', 'f6f'], 'filed and archived: the next email');
    const undo = await turn({ sessionId: sid, toolset: 'v2', userText: 'Undo.', voice: { attention: 'screen' } });
    assert.deepEqual([undo.of('undone')[0].kind, gmail.threads.get('f6e').messages[0].labelIds.sort()], ['label', ['INBOX', 'UNREAD']]);
    gmail.labels = null;
    store.set('users/u1/agentIndex/people', { entries: [{ name: 'Dana Wu', email: 'dana@corp.com', count: 4, last: Date.now() }], updatedAt: Date.now() });
    people.forgetPeople('u1');
    const vip = await turn({ sessionId: sid, toolset: 'v2', userText: 'Make Dana a VIP.', voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_f6g', name: 'contact', args: { action: 'set_vip', person: 'Dana', vip: true } }] }]);
    assert.deepEqual(vip.of('notice').map((e) => e.text), ['Saved: Dana is a VIP']);
    assert.deepEqual(vip.of('speak').map((e) => [e.text, e.earcon]), [["Dana's a VIP now.", 'done']]);
    assert.equal(store.get('users/u1/contacts/dana@corp.com')?.vip ?? Object.entries(Object.fromEntries(store)).find(([k]) => k.startsWith('users/u1/contacts/') && k.includes('dana'))?.[1]?.vip, true);
    const list = await turn({ sessionId: sid, toolset: 'v2', userText: 'Who are my VIPs?', voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_f6h', name: 'inbox_overview', args: { action: 'vip' } }] }]);
    assert.match(list.of('speak')[0].text, /^Your VIPs: .*Dana/);
  });
}
