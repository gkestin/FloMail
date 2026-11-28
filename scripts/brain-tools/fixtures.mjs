/**
 * The tools layer's contract fixtures (scripts/voice/fixtures/contract/tools/*.json) run
 * through the REAL loop: the same requests, the same mail (Gmail fetch mock), the scripted
 * model. `match: "partial"` — event types and order exact, every given field equal (objects
 * recursively, arrays elementwise with equal length), others free; `match: "exact"` — the
 * events exactly (volatile keys by type). FX_UPDATE=1 rewrites a fixture with the events the
 * server emits now and marks it exact.
 */
import { writeFileSync } from 'node:fs';

const VOLATILE_PLACEHOLDER = { 'undo.id': 'u-volatile', undoId: 'u-volatile', summary: 'volatile', metrics: { path: 'volatile', totalMs: 0 } };

function atPath(obj, parts) {
  return parts.reduce((o, k) => (o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined), obj);
}

function partial(assert, actual, expected, where) {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${where}: expected an array, got ${JSON.stringify(actual)?.slice(0, 200)}`);
    assert.equal(actual.length, expected.length, `${where}: length (${JSON.stringify(actual).slice(0, 300)})`);
    expected.forEach((e, i) => partial(assert, actual[i], e, `${where}[${i}]`));
    return;
  }
  if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object', `${where}: expected an object, got ${JSON.stringify(actual)}`);
    for (const [k, v] of Object.entries(expected)) partial(assert, actual[k], v, `${where}.${k}`);
    return;
  }
  assert.deepEqual(actual, expected, where);
}

/** Volatile times as fixed offsets from the fixture's clock (so a refill does not churn). */
const VOLATILE_TIME = { 'results.at': 0, 'pending.createdAt': 0, 'pending.commitAt': 10_000, undoUntil: 5_000, 'undo.expiresAt': 600_000 };

function normalized(events, volatile, T) {
  return JSON.parse(JSON.stringify(events)).map((ev) => {
    for (const p of volatile) {
      const parts = p.split('.');
      const parent = atPath(ev, parts.slice(0, -1));
      const key = parts[parts.length - 1];
      if (!parent || typeof parent !== 'object' || !(key in parent)) continue;
      if (p in VOLATILE_PLACEHOLDER) parent[key] = VOLATILE_PLACEHOLDER[p];
      else if (T !== undefined && p in VOLATILE_TIME && typeof parent[key] === 'number') parent[key] = T + VOLATILE_TIME[p];
      else if (p === 'callId' && String(parent[key]).startsWith('toolu_reflex_')) parent[key] = 'toolu_reflex_volatile';
      else if (p === 'callId' && String(parent[key]).startsWith('toolu_action_')) parent[key] = 'toolu_action_volatile';
    }
    return ev;
  });
}

export function assertEvents(assert, actual, expected, volatile, match, where) {
  assert.deepEqual(actual.map((x) => x.type), expected.map((x) => x.type), `${where}: event order`);
  const a = normalized(actual, volatile);
  expected.forEach((ev, i) => {
    const e = JSON.parse(JSON.stringify(ev));
    for (const p of volatile) {
      const parts = p.split('.');
      const want = atPath(e, parts);
      if (want === undefined) continue;
      assert.equal(typeof atPath(actual[i], parts), typeof want, `${where}: ${ev.type}.${p} present`);
      const pa = atPath(a[i], parts.slice(0, -1));
      const pe = atPath(e, parts.slice(0, -1));
      if (pa && pe) pe[parts[parts.length - 1]] = pa[parts[parts.length - 1]];
    }
    if (match === 'exact') assert.deepEqual(a[i], e, `${where}: event ${i} (${ev.type})`);
    else partial(assert, a[i], e, `${where}: event ${i} (${ev.type})`);
  });
}

/** Gmail resources for a fixture thread: optional earlier messages, then the latest. */
export function fixtureThread(t, T, b64url) {
  const all = [...(t.earlier || []), { from: t.from, to: t.to, date: t.date, body: t.body, labels: t.labels, headers: t.headers }];
  const messages = all.map((m, i) => {
    const id = `${t.id}-m${i + 1}`;
    const at = m.date ? Date.parse(m.date) : T;
    const headers = [['From', m.from], ['To', m.to || 'Greg Kestin <greg@example.com>'], ['Subject', i === all.length - 1 ? t.subject : t.subject.replace(/^Re: /, '')], ['Date', new Date(at).toUTCString()], ['Message-ID', `<${id}@mail>`], ...Object.entries(m.headers || {})].map(([name, value]) => ({ name, value }));
    return { id, threadId: t.id, labelIds: [...(m.labels || t.labels)], snippet: m.body.slice(0, 60), internalDate: String(at), payload: { mimeType: 'text/plain', headers, body: { data: b64url(m.body) } } };
  });
  return { id: t.id, messages };
}

/** A commit step's item: its own id, or '$last' = the newest pending_action id among the turns so far. */
export function commitId(t, outputs) {
  if (t.commit.id !== '$last') return t.commit.id;
  const seen = outputs.flat().filter((e) => e.type === 'pending_action');
  return seen.length ? seen[seen.length - 1].pending.id : undefined;
}

export function makeRunner(h) {
  const { assert, store, gmail, runTurn, CollectSink, scripted, http, parseVoiceExtras, parseTurnEvent, b64url, extra = {} } = h;
  return async function runToolsFixture(f, { file } = {}) {
    const T = Date.parse(f.setup.now);
    const uid = 'ufx';
    for (const key of [...store.keys()]) if (key.startsWith(`users/${uid}/threadIntros/`) || key === `users/${uid}/agentIndex/people` || key === `users/${uid}`) store.delete(key);
    for (const t of f.setup.threads) gmail.threads.set(t.id, fixtureThread(t, T, b64url));
    for (const [id, intro] of Object.entries(f.setup.intros || {})) {
      const thread = gmail.threads.get(id);
      store.set(`users/${uid}/threadIntros/${id}`, { lastMessageId: thread.messages[thread.messages.length - 1].id, intro, at: T });
    }
    if (f.setup.people) store.set(`users/${uid}/agentIndex/people`, { entries: f.setup.people.map((p) => ({ ...p, last: T - 86_400_000 })), updatedAt: T });
    if (f.setup.user) store.set(`users/${uid}`, { ...(f.setup.user.lastVoiceSessionAt ? { lastVoiceSessionAt: Date.parse(f.setup.user.lastVoiceSessionAt) } : {}) });
    h.forgetPeople?.(uid);
    gmail.search = new Map((f.setup.search || []).map((s) => [s.q, s.threadIds]));
    gmail.labels = f.setup.labels || null;
    await extra.before?.(f, T);
    const realNow = Date.now;
    const started = realNow();
    let offset = 0;
    Date.now = () => T + offset + (realNow() - started);
    const outputs = [];
    try {
      for (const [i, t] of f.turns.entries()) {
        offset += t.advanceMs || 0;
        const where = `${f.name} turn ${i}`;
        const sink = new CollectSink();
        if (t.commit) {
          const events = await extra.commit(f, t, uid, outputs);
          for (const e of events) sink.emit(e);
        } else {
          const r = t.request;
          const model = scripted(JSON.parse(JSON.stringify(t.script || [])));
          const controller = f.setup.abortOn && !r.voice?.turnId ? new AbortController() : null;
          gmail.hook = controller ? (u) => (u.includes(f.setup.abortOn === 'messages.list' ? '/messages?' : f.setup.abortOn) ? controller.abort() : undefined) : null;
          try {
            await runTurn({ uid, userEmail: f.setup.userEmail, userName: 'Greg', mode: r.mode, sessionId: r.sessionId, tz: r.tz, sink, provider: model.provider, toolset: f.setup.toolset, userText: r.text, event: parseTurnEvent(r.event), focusPatch: http.parseFocusPatch(r.focus), voice: parseVoiceExtras(r.voice), turnId: http.parseTurnId(r), ...(controller ? { signal: controller.signal } : {}) });
          } finally {
            gmail.hook = null;
          }
        }
        if (process.env.FX_DEBUG) console.error(where, JSON.stringify(sink.events.map((e) => (e.type === 'speak' ? `speak:${e.kind}:${e.text}` : e.type))));
        outputs.push(sink.events);
        if (process.env.FX_UPDATE === '1') t.events = normalized(sink.events, f.volatile, T + offset);
        else assertEvents(assert, sink.events, t.events, f.volatile, f.match, where);
      }
    } finally {
      Date.now = realNow;
      gmail.labels = null;
    }
    if (process.env.FX_UPDATE === '1' && file) {
      f.match = 'exact';
      writeFileSync(file, `${JSON.stringify(f, null, 2)}\n`);
    }
    return outputs;
  };
}
