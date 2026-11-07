'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { collection, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';

export interface NewMailEvent {
  id: string;
  type: 'new_mail';
  threadId: string;
  messageId?: string;
  from: string;
  fromEmail?: string;
  subject: string;
  snippet?: string;
  at: number;
}

/**
 * Subscribes to users/{uid}/events written by the Gmail push handler and
 * surfaces events newer than mount time. The client remembers the last `at`
 * it has shown in memory, so nothing is re-toasted and no deletes are needed.
 */
export function useNewMailEvents(uid: string | undefined): { events: NewMailEvent[]; dismiss: (id: string) => void; dismissAll: () => void } {
  const [events, setEvents] = useState<NewMailEvent[]>([]);
  // Set on first subscribe (not during render): only events after this moment are shown.
  const mountedAt = useRef<number | null>(null);
  const lastSeenAt = useRef(0);

  useEffect(() => {
    if (!uid) return;
    if (mountedAt.current === null) {
      mountedAt.current = Date.now();
      lastSeenAt.current = mountedAt.current;
    }
    const q = query(collection(db, 'users', uid, 'events'), where('at', '>', mountedAt.current), orderBy('at', 'asc'));
    const unsub = onSnapshot(
      q,
      (snap) => {
        const fresh: NewMailEvent[] = [];
        snap.docChanges().forEach((change) => {
          if (change.type !== 'added') return;
          const d = change.doc.data() as Omit<NewMailEvent, 'id'>;
          if (d.type !== 'new_mail' || typeof d.at !== 'number' || d.at <= lastSeenAt.current) return;
          fresh.push({ id: change.doc.id, ...d });
        });
        if (fresh.length === 0) return;
        lastSeenAt.current = Math.max(lastSeenAt.current, ...fresh.map((e) => e.at));
        setEvents((prev) => [...prev, ...fresh].slice(-5));
      },
      (err) => console.warn('[new-mail] subscription error', err)
    );
    return unsub;
  }, [uid]);

  const dismiss = useCallback((id: string) => setEvents((prev) => prev.filter((e) => e.id !== id)), []);
  const dismissAll = useCallback(() => setEvents([]), []);
  return { events, dismiss, dismissAll };
}
