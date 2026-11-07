import { NextRequest, NextResponse } from 'next/server';
import { requireUser, errorResponse } from '@/lib/server/auth';
import { snoozeThread, unsnoozeThread } from '@/lib/gmail';
import { computeSnoozeUntil, isSnoozeOptionId } from '@/lib/snooze-options';

// ============================================================================
// SNOOZE API ROUTE (v1 client flow)
// ============================================================================
// Applies the Gmail label changes for snoozing/unsnoozing with the access token
// the browser sends. The Firestore tracking record is written by the CLIENT
// (client SDK, authenticated) BEFORE it calls this route, and rolled back if
// this route fails -- see handleSnooze in FloMailApp.tsx / InboxList.tsx.
//
// Server-side flows (the v2 agent tool, the cron wake job) do not use this
// route; they use the admin-SDK helpers in src/lib/server/snooze.ts, which
// enforce the same record-before-label invariant.
//
// Background wake-up of expired snoozes runs in /api/cron/process.

export const dynamic = 'force-dynamic';

interface SnoozeRequestBody {
  action?: unknown;
  threadId?: unknown;
  accessToken?: unknown;
  /** Preset id from the shared table (src/lib/snooze-options.ts). */
  snoozeOption?: unknown;
  /** ISO date for the `custom` preset. */
  customDate?: unknown;
  /**
   * Preferred: the wake-up instant the client already computed in the user's
   * local time (ISO). When present it wins over snoozeOption/customDate, which
   * the server can only resolve in its own (UTC) time zone.
   */
  snoozeUntil?: unknown;
}

function parseIsoDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * POST /api/snooze
 *
 * Body:
 * - action: 'snooze' | 'unsnooze'
 * - threadId: string
 * - accessToken: string
 * - snoozeUntil?: string (ISO)      — preferred for 'snooze'
 * - snoozeOption?: SnoozeOptionId   — fallback for 'snooze' (resolved server-side)
 * - customDate?: string (ISO)       — with snoozeOption === 'custom'
 *
 * Response: { success: true, snoozeUntil: ISO } for snooze, { success: true } for unsnooze.
 */
export async function POST(request: NextRequest) {
  // Auth first: modifies the user's mailbox labels.
  try {
    await requireUser(request);
  } catch (e) {
    return errorResponse(e);
  }

  try {
    const body = (await request.json()) as SnoozeRequestBody;
    const { action, threadId, accessToken } = body;

    if (typeof action !== 'string' || typeof threadId !== 'string' || !threadId || typeof accessToken !== 'string' || !accessToken) {
      return NextResponse.json(
        { error: 'Missing required fields: action, threadId, accessToken' },
        { status: 400 }
      );
    }

    switch (action) {
      case 'snooze': {
        // Resolve when to unsnooze. The client's instant wins (correct time zone).
        let snoozeUntil = parseIsoDate(body.snoozeUntil);
        if (!snoozeUntil) {
          if (!isSnoozeOptionId(body.snoozeOption)) {
            return NextResponse.json(
              { error: 'Missing snoozeUntil (ISO) or a valid snoozeOption for snooze action' },
              { status: 400 }
            );
          }
          const customDate = parseIsoDate(body.customDate) ?? undefined;
          if (body.snoozeOption === 'custom' && !customDate) {
            return NextResponse.json({ error: 'customDate (ISO) is required for the custom option' }, { status: 400 });
          }
          snoozeUntil = computeSnoozeUntil(body.snoozeOption, new Date(), { customDate });
        }
        if (snoozeUntil.getTime() <= Date.now()) {
          return NextResponse.json({ error: 'snoozeUntil must be in the future' }, { status: 400 });
        }

        // Apply Gmail label changes (remove INBOX, add FloMail/Snoozed)
        await snoozeThread(accessToken, threadId);

        return NextResponse.json({
          success: true,
          snoozeUntil: snoozeUntil.toISOString(),
        });
      }

      case 'unsnooze': {
        // Manually unsnooze (before time is up) or auto-unsnooze
        await unsnoozeThread(accessToken, threadId);
        return NextResponse.json({ success: true });
      }

      default:
        return NextResponse.json(
          { error: `Unknown action: ${action}` },
          { status: 400 }
        );
    }
  } catch (error: unknown) {
    console.error('[Snooze API] Error:', error);
    const message = error instanceof Error ? error.message : 'Failed to process snooze action';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
