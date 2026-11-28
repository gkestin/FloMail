/** Pure logic behind the voice UI (src/components/voice): what a screen reader hears from the transcript. */
export async function run({ test, load, assert }) {
  const announce = await load('src/components/voice/announce.ts');

  // ── screen reader output (reviewer finding 14) ─────────────────────────────
  await test('announcer: only final items the voice is not saying are announced — never interim words or captions', () => {
    const spoken = new Set(['a1']);
    const isSpoken = (id) => spoken.has(id);
    const items = [
      { kind: 'user', id: 'u1', text: 'Archive', at: 0, interim: true },
      { kind: 'assistant', id: 'a1', text: 'Archived. Next up is Parth.', at: 0, streaming: false },
    ];
    assert.equal(announce.latestAnnouncement(items, 0, isSpoken), null); // interim words and a spoken caption: silence
    items[0] = { kind: 'user', id: 'u1', text: 'Archive it.', at: 0 };
    assert.equal(announce.latestAnnouncement(items, 0, isSpoken), null); // the user's own words are not read back
    items.push({ kind: 'tool', id: 't1', name: 'archive_thread', label: 'Archiving…', status: 'running', at: 0 });
    assert.equal(announce.latestAnnouncement(items, 0, isSpoken), null);
    items.push({ kind: 'action', id: 'x1', action: 'archive', label: "Archived — Klarna: 'Use Klarna everywhere'", threadIds: ['t1'], at: 0 });
    assert.deepEqual(announce.latestAnnouncement(items, 0, isSpoken), { id: 'x1', text: "Archived — Klarna: 'Use Klarna everywhere'" });
    items.push({ kind: 'reading', id: 'r1', source: 'email', parts: ['Hi Greg'], at: 0 });
    items.push({ kind: 'assistant', id: 'a2', text: 'Typed while paus', at: 0, streaming: true });
    assert.equal(announce.latestAnnouncement(items, 0, isSpoken).id, 'x1'); // still streaming: wait for the final text
    items[items.length - 1] = { kind: 'assistant', id: 'a2', text: 'Typed while paused: shown as text.', at: 0, streaming: false };
    assert.deepEqual(announce.latestAnnouncement(items, 0, isSpoken), { id: 'a2', text: 'Typed while paused: shown as text.' });
    items.push({ kind: 'notice', id: 'n1', text: 'Paused after 5 minutes of quiet — tap the mic to resume.', level: 'info', at: 0 });
    assert.equal(announce.latestAnnouncement(items, 0, isSpoken).id, 'n1');
    assert.equal(announce.latestAnnouncement(items, items.length, isSpoken), null); // history from an earlier visit is not announced
    assert.equal(announce.announcementFor({ kind: 'sent', id: 's', to: ['dana@example.com'], at: 0 }, false), 'Sent to dana@example.com');
    assert.equal(announce.announcementFor({ kind: 'tool', id: 't', name: 'x', label: 'Archiving…', status: 'failed', at: 0 }, false), 'Archiving… failed');
  });
}
