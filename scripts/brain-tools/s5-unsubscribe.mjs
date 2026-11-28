/** S5 — pending unsubscribe: one-click only, guarded POST, a pending field with its own commit / cron, pending items first in undo, the "also archive" offer. */
import path from 'node:path';
import { commitId, makeRunner } from './fixtures.mjs';

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, store, gmail, addThread, focusOn, toolsFixtures } = h;
  const unsub = await jiti.import(path.join(root, 'src/lib/agent/tools/unsubscribe.ts'));
  const commit = await jiti.import(path.join(root, 'src/lib/agent/unsubscribe-commit.ts'));
  const guarded = await jiti.import(path.join(root, 'src/lib/server/guarded-fetch.ts'));
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const { runPendingUnsubscribesJob } = await jiti.import(path.join(root, 'src/lib/server/jobs/pending-unsubscribes.ts'));
  const pendingOf = (sid) => Object.values(doc(sid)?.pendingUnsubscribes || {})[0];
  const nonePending = (sid) => !doc(sid)?.pendingUnsubscribe && !Object.keys(doc(sid)?.pendingUnsubscribes || {}).length;
  const clearPending = (data) => {
    delete data.pendingUnsubscribes;
    delete data.pendingUnsubscribeDueAt;
    delete data.pendingUnsubscribe;
  };
  const dnsOf = (table) => async (host) => (table[host] ? [{ address: table[host], family: table[host].includes(':') ? 6 : 4 }] : Promise.reject(new Error('ENOTFOUND')));

  const runFixture = makeRunner({
    ...h,
    forgetPeople: people.forgetPeople,
    extra: {
      before: (f) => {
        guarded.setHostResolver(dnsOf(f.setup.dns || {}));
        gmail.http = new Map(Object.entries(f.setup.http || {}));
        gmail.posts = [];
      },
      commit: async (f, t, uid, outputs) => (await commit.commitPendingUnsubscribe(uid, t.commit.sessionId, commitId(t, outputs), { force: true })).events,
    },
  });

  test('S5 · List-Unsubscribe: https + RFC 8058 one-click, mailto only, https without one-click, nothing', () => {
    assert.deepEqual(unsub.parseUnsubscribe('<https://k.example/u?x=1>, <mailto:u@k.example>', 'List-Unsubscribe=One-Click'), { https: 'https://k.example/u?x=1', mailto: 'mailto:u@k.example', oneClick: true });
    assert.deepEqual(unsub.parseUnsubscribe('<mailto:u@k.example?subject=unsub>', undefined), { mailto: 'mailto:u@k.example?subject=unsub', oneClick: false });
    assert.deepEqual(unsub.parseUnsubscribe('<https://k.example/u>', undefined), { https: 'https://k.example/u', oneClick: false });
    assert.deepEqual(unsub.parseUnsubscribe('<http://k.example/u>', 'List-Unsubscribe=One-Click'), { oneClick: false }, 'http is never used');
    assert.deepEqual(unsub.parseUnsubscribe(undefined, undefined), { oneClick: false });
  });

  await testAsync('S5 · the guarded POST: https only, the host must resolve to public addresses on every hop, redirects followed by hand and checked again, no credentials, the RFC 8058 body', async () => {
    const table = { 'ok.example': '93.184.216.34', 'inside.example': '10.0.0.7', 'v6.example': 'fd00::1', 'moved.example': '93.184.216.35', 'elsewhere.example': '93.184.216.36' };
    guarded.setHostResolver(dnsOf(table));
    gmail.http = new Map([['POST https://ok.example/u', 200], ['POST https://moved.example/u', 302], ['GET https://elsewhere.example/', 200], ['POST https://gone.example/u', 410]]);
    gmail.posts = [];
    assert.deepEqual(await guarded.oneClickUnsubscribe('https://ok.example/u'), { ok: true, status: 200 });
    const post = gmail.posts[0];
    assert.deepEqual([post.method, post.body, post.redirect, post.credentials, post.headers['Content-Type']], ['POST', 'List-Unsubscribe=One-Click', 'manual', 'omit', 'application/x-www-form-urlencoded']);
    // M3 / minor 10: a 302 is followed (as a GET, without the body) through the guard; the final answer decides.
    assert.deepEqual(await guarded.oneClickUnsubscribe('https://moved.example/u'), { ok: true, status: 200 });
    assert.deepEqual(gmail.posts.slice(1).map((p) => [p.method, p.url, p.body ?? null, p.redirect]), [['POST', 'https://moved.example/u', 'List-Unsubscribe=One-Click', 'manual'], ['GET', 'https://elsewhere.example/', null, 'manual']]);
    guarded.setHostResolver(dnsOf({ ...table, 'elsewhere.example': '10.9.9.9' }));
    const rebound = await guarded.oneClickUnsubscribe('https://moved.example/u');
    assert.deepEqual([rebound.ok, rebound.permanent, /redirect went to a host that resolves to a private address/.test(rebound.reason)], [false, true, true], 'every hop is resolved and checked');
    assert.equal(gmail.posts.length, 4, 'the private hop was never requested');
    guarded.setHostResolver(dnsOf(table));
    const gone = await guarded.oneClickUnsubscribe('https://gone.example/u');
    assert.equal(gone.reason, 'the host does not resolve (ENOTFOUND)');
    assert.equal(gone.permanent, false, 'a name that does not resolve may be a blip');
    guarded.setHostResolver(dnsOf({ ...table, 'gone.example': '93.184.216.37' }));
    assert.deepEqual(await guarded.oneClickUnsubscribe('https://gone.example/u'), { ok: false, status: 410, reason: 'the list answered 410', permanent: true });
    assert.match((await guarded.oneClickUnsubscribe('https://inside.example/u')).reason, /private address/);
    assert.match((await guarded.oneClickUnsubscribe('https://v6.example/u')).reason, /private address/);
    assert.match((await guarded.oneClickUnsubscribe('https://nowhere.example/u')).reason, /does not resolve/);
    assert.match((await guarded.oneClickUnsubscribe('http://ok.example/u')).reason, /only https/);
    assert.match((await guarded.oneClickUnsubscribe('https://127.0.0.1/u')).reason, /Private or local/);
    assert.equal(gmail.posts.length, 5, 'nothing else was sent');
  });

  for (const f of toolsFixtures.filter((x) => x.milestone === 'S5')) {
    await testAsync(`S5 · contract fixture "${f.name}": the real loop emits the contract's events`, async () => {
      await runFixture(f, { file: f.file });
      if (f.name === 'tools-unsubscribe-commit') assert.deepEqual(gmail.posts.map((p) => [p.url, p.body]), [['https://klarna.example/unsub?u=1', 'List-Unsubscribe=One-Click']]);
      if (f.name === 'tools-unsubscribe-cancel' || f.name === 'tools-unsubscribe-archive-undo' || f.name === 'tools-offer-accept') assert.deepEqual(gmail.posts, [], 'nothing was posted');
    });
  }

  const klarna = (id, headers) => {
    addThread(id, 'Klarna <news@klarna.com>', `Deal ${id}`, 'Shop now.');
    const m = gmail.threads.get(id).messages[0];
    m.payload.headers.push(...Object.entries(headers).map(([name, value]) => ({ name, value })));
  };

  await testAsync('S5 · no one-click: no link → offer to archive their mail; mailto only → never sends mail, offers the archive; https without one-click → the link is in the email; nothing archived', async () => {
    addThread('u5-next', 'Maya Chen <maya@example.edu>', 'Lab', 'Room change.');
    const cases = [
      ['u5-none', {}, "There's no unsubscribe link — want me to archive their mail instead?", true],
      ['u5-mailto', { 'List-Unsubscribe': '<mailto:unsub@klarna.example>' }, 'Klarna only takes unsubscribes by email — want me to archive their mail instead?', true],
      ['u5-web', { 'List-Unsubscribe': '<https://klarna.example/prefs>' }, 'Their unsubscribe needs a web page — the link is in the email.', false],
    ];
    for (const [id, headers, line, offers] of cases) {
      klarna(id, headers);
      gmail.search.set('in:inbox from:(news@klarna.com)', [id]);
      const before = gmail.calls.filter((c) => /\/modify$/.test(c.url)).length;
      const t = await turn({ sessionId: `voice:${id}`, toolset: 'v2', userText: 'Unsubscribe me from these.', focusPatch: focusOn(id, [id, 'u5-next']), voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: `toolu_${id}`, name: 'unsubscribe', args: {} }] }]);
      assert.deepEqual(t.of('speak').map((e) => e.text), [line], id);
      assert.equal(t.of('pending_action').length, 0);
      assert.equal(gmail.calls.filter((c) => /\/modify$/.test(c.url)).length, before, `${id}: nothing archived`);
      assert.equal(t.of('offer').length, offers ? 1 : 0);
      assert.ok(nonePending(`voice:${id}`));
      if (offers) {
        const yes = await turn({ sessionId: `voice:${id}`, toolset: 'v2', userText: 'Yes.', voice: { attention: 'eyes-free' } });
        assert.deepEqual(yes.of('action').map((e) => [e.action, e.threadIds]), [['batch', [id]]], `${id}: yes archives their mail`);
      }
    }
    gmail.search.clear();
  });

  await testAsync('S5 · commit failures: transient → kept (undo still works), retried by the cron job; given up after three → the email is back in the inbox, the failure shown with Retry; a commit not yet due waits', async () => {
    guarded.setHostResolver(dnsOf({ 'klarna.example': '93.184.216.34' }));
    gmail.http = new Map([['POST https://klarna.example/unsub?u=9', 503]]);
    gmail.posts = [];
    klarna('u5-fail', { 'List-Unsubscribe': '<https://klarna.example/unsub?u=9>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    addThread('u5-after', 'Maya Chen <maya@example.edu>', 'Lab', 'Room change.');
    const sid = 'voice:u5-fail';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Unsubscribe from these.', focusPatch: focusOn('u5-fail', ['u5-fail', 'u5-after']), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_u5_fail', name: 'unsubscribe', args: {} }] }]);
    assert.ok(!gmail.threads.get('u5-fail').messages[0].labelIds.includes('INBOX'), 'archived at command time');
    const pid = pendingOf(sid).id;
    const early = await commit.commitPendingUnsubscribe('u1', sid, pid, {});
    assert.deepEqual([early.status, early.events, early.retryAfterMs > 9000], ['not_due', [], true]);
    const first = await commit.commitPendingUnsubscribe('u1', sid, pid, { force: true });
    assert.deepEqual([first.status, pendingOf(sid).attempts, pendingOf(sid).committing, first.retryAfterMs], ['retrying', 1, false, 15_000]);
    assert.deepEqual(first.events.map((e) => [e.type, e.pending.id, e.pending.commitAt]), [['pending_action', pid, pendingOf(sid).commitAt]], 'the client is told the new commitAt');
    const due = pendingOf(sid).commitAt;
    assert.equal(doc(sid).pendingUnsubscribeDueAt, due, 'the cron job finds it by its earliest commitAt');
    for (const [key, data] of store) if (key.includes('/agentSessions/') && data && !key.endsWith(sid)) clearPending(data); // earlier tests' leftovers
    const job1 = await runPendingUnsubscribesJob(due + 1);
    assert.deepEqual([job1.scanned, job1.retrying], [1, 1]);
    const job2 = await runPendingUnsubscribesJob(pendingOf(sid).commitAt + 1);
    assert.deepEqual([job2.scanned, job2.failed], [1, 1]);
    assert.ok(nonePending(sid) && doc(sid).pendingUnsubscribeDueAt === undefined);
    assert.equal(doc(sid).unsubscribeOutcomes[pid].status, 'failed');
    assert.ok(gmail.threads.get('u5-fail').messages[0].labelIds.includes('INBOX'), 'given up: the email is not left archived');
    assert.equal(gmail.posts.length, 3);
    assert.match(JSON.stringify(doc(sid).ledger), /Could not unsubscribe from Klarna \(the list answered 503\)/);
    // the failure as the client gets it from its own commit
    klarna('u5-fail2', { 'List-Unsubscribe': '<https://inside.example/u>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    guarded.setHostResolver(dnsOf({ 'inside.example': '192.168.1.4' }));
    const sid2 = 'voice:u5-fail2';
    await turn({ sessionId: sid2, toolset: 'v2', userText: 'Unsubscribe from these.', focusPatch: focusOn('u5-fail2', ['u5-fail2']), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_u5_fail2', name: 'unsubscribe', args: {} }] }]);
    const failed = await commit.commitPendingUnsubscribe('u1', sid2, pendingOf(sid2).id, { force: true });
    assert.equal(failed.status, 'failed', 'a private address is not transient');
    assert.deepEqual(failed.events.map((e) => e.type), ['pending_cancelled', 'tool_finished']);
    assert.deepEqual([failed.events[1].ok, failed.events[1].what, failed.events[1].retry], [false, 'unsubscribe from Klarna', { kind: 'unsubscribe', threadId: 'u5-fail2', retry: true }]);
    assert.equal(failed.spoken, "Couldn't unsubscribe from Klarna — the email is back in your inbox.");
    // the Retry tap is the card's unsubscribe: a new pending request
    guarded.setHostResolver(dnsOf({ 'inside.example': '93.184.216.40' }));
    const retry = await turn({ sessionId: sid2, toolset: 'v2', event: 'card_action', voice: { attention: 'screen', cardAction: failed.events[1].retry } });
    assert.equal(retry.of('pending_action').length, 1, 'a tap passes the word gate');
    clearPending(doc(sid2));
    gmail.http = new Map();
  });

  await testAsync('S5 · undo against a commit in flight says it is too late and leaves it; T5: the model cannot unsubscribe on its own', async () => {
    guarded.setHostResolver(dnsOf({ 'klarna.example': '93.184.216.34' }));
    klarna('u5-late', { 'List-Unsubscribe': '<https://klarna.example/unsub?u=2>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    const sid = 'voice:u5-late';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Stop sending me these.', focusPatch: focusOn('u5-late', ['u5-late']), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_u5_late', name: 'unsubscribe', args: {} }] }]);
    Object.assign(pendingOf(sid), { committing: true, committingAt: Date.now() });
    const late = await turn({ sessionId: sid, toolset: 'v2', userText: 'Undo.', voice: { attention: 'screen' } });
    assert.deepEqual(late.of('speak').map((e) => e.text), ['Too late — it is going through right now.']);
    assert.ok(pendingOf(sid));
    clearPending(doc(sid));
    klarna('u5-gate', { 'List-Unsubscribe': '<https://klarna.example/unsub?u=3>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    const fooled = await turn({ sessionId: 'voice:u5-gate', toolset: 'v2', userText: 'What is this about?', focusPatch: focusOn('u5-gate'), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_u5_gate', name: 'unsubscribe', args: {} }] }, { text: 'A Klarna promo. Want me to unsubscribe you?' }]);
    assert.equal(fooled.of('pending_action').length, 0);
    assert.ok(nonePending('voice:u5-gate'));
    guarded.setHostResolver(null);
  });
}
