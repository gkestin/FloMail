/**
 * POST /api/agent/action — UI buttons that bypass the model, and client-injected
 * context notes. Body: { sessionId, kind, text?, draft?, focus? } with kind:
 *   'undo_send'      — Undo on the send banner
 *   'undo_last'      — Undo on an action marker
 *   'send'           — Send on the DraftCard (arms the 5 s undo window)
 *   'discard_draft'  — Discard on the DraftCard
 *   'save_draft'     — Save on the DraftCard (sync to Gmail)
 *   'inject_context' — note for the next turn ("Now viewing: …")
 *   'confirm_batch'  — Confirm on the batch preview card ({ batchId, threadIds? });
 *                      runs the brain's confirm_batch tool so lastAction/undo and the ledger are set
 *   'cancel_batch'   — Cancel on the batch preview card ({ batchId })
 * Responds with { ok, message, events: UIEvent[], spoken? } — `events` are the
 * action's UI events (same reducer as a turn), `spoken` one short line a voice
 * client can say as is.
 *
 * 'undo_send' is the fast path the voice client takes when the user says
 * "stop" / "wait" / "no" / "cancel" while a send is pending: one Firestore
 * transaction, no Gmail token, no session reconcile. Idempotent — a repeat
 * answers ok with no events and "Nothing is waiting to send." On success:
 * events = [send_cancelled, draft], spoken = "Stopped — the draft is back."
 */
import type { NextRequest } from 'next/server';
import { CollectSink } from '@/lib/agent/events';
import { parseDraftPatch, parseFocusPatch, parseMode, readJson, requireSessionId } from '@/lib/agent/http';
import { withAgentContext } from '@/lib/agent/loop';
import { getTool } from '@/lib/agent/tools';
import { undoLastAction } from '@/lib/agent/tools/actions';
import { clearDraft, syncGmailDraft } from '@/lib/agent/tools/draft';
import { undoPendingSend } from '@/lib/agent/send-commit';
import { armSend } from '@/lib/agent/tools/send';
import { errorText } from '@/lib/agent/tools/helpers';
import type { AgentContext, ToolResult } from '@/lib/agent/types';
import { deleteGmailDraft } from '@/lib/gmail';
import { HttpError, errorResponse, requireUser } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const KINDS = ['undo_send', 'undo_last', 'send', 'discard_draft', 'save_draft', 'inject_context', 'confirm_batch', 'cancel_batch'] as const;
type ActionKind = (typeof KINDS)[number];

interface BatchArgs {
  batchId?: string;
  threadIds?: string[];
}

function parseBatchArgs(body: Record<string, unknown>): BatchArgs {
  return {
    batchId: typeof body.batchId === 'string' && body.batchId ? body.batchId : undefined,
    threadIds: Array.isArray(body.threadIds) ? (body.threadIds as unknown[]).filter((t): t is string => typeof t === 'string') : undefined,
  };
}

/** Run one of the brain's registered tools directly (no model round-trip); it emits its own events. */
async function runTool(ctx: AgentContext, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = getTool(name);
  if (!tool) throw new HttpError(500, `Tool ${name} is not registered`);
  const callId = `toolu_action_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  ctx.emit({ type: 'tool_started', name, label: typeof tool.statusLabel === 'function' ? tool.statusLabel(args) : tool.statusLabel, callId });
  const result = await tool.execute(ctx, args);
  const ok = !result.content.startsWith('ERROR:');
  ctx.emit({ type: 'tool_finished', name, label: typeof tool.statusLabel === 'function' ? tool.statusLabel(args) : tool.statusLabel, ok, summary: result.content.slice(0, 160), callId });
  return result;
}

function parseKind(value: unknown): ActionKind {
  if (typeof value === 'string' && (KINDS as readonly string[]).includes(value)) return value as ActionKind;
  throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);
}

async function discard(ctx: AgentContext): Promise<ToolResult> {
  const current = ctx.session.draft;
  if (!current) return { content: 'ERROR: no draft' };
  if (current.gmailDraftId) await deleteGmailDraft(ctx.accessToken, current.gmailDraftId).catch(() => undefined);
  clearDraft(ctx, 'discarded');
  ctx.log({ kind: 'draft', label: `Discarded the draft to ${current.to.join(', ')}`, threadId: current.threadId });
  return { content: 'Discarded. What next?' };
}

async function save(ctx: AgentContext): Promise<ToolResult> {
  const current = ctx.session.draft;
  if (!current) return { content: 'ERROR: no draft' };
  const saved = await syncGmailDraft(ctx, current);
  ctx.session.draft = saved;
  ctx.patchSession({ draft: saved });
  ctx.emit({ type: 'draft', draft: saved });
  ctx.emit({ type: 'notice', text: 'Draft saved' });
  ctx.log({ kind: 'draft', label: `Saved the draft to ${saved.to.join(', ')} in Gmail`, threadId: saved.threadId });
  return { content: 'Draft saved' };
}

function inject(ctx: AgentContext, text: string): ToolResult {
  const notes = [...(ctx.session.pendingContext || []), text].slice(-10);
  ctx.patchSession({ pendingContext: notes });
  return { content: 'noted' };
}

async function runAction(ctx: AgentContext, kind: ActionKind, text: string, batch: BatchArgs): Promise<ToolResult> {
  switch (kind) {
    case 'confirm_batch':
      return runTool(ctx, 'confirm_batch', { batch_id: batch.batchId, thread_ids: batch.threadIds });
    case 'cancel_batch':
      return runTool(ctx, 'cancel_batch', { batch_id: batch.batchId });
    case 'undo_last':
      return undoLastAction(ctx);
    case 'send':
      return armSend(ctx);
    case 'discard_draft':
      return discard(ctx);
    case 'save_draft':
      return save(ctx);
    case 'inject_context':
      if (!text.trim()) throw new HttpError(400, 'text is required for inject_context');
      return inject(ctx, text.trim().slice(0, 500));
    default:
      throw new HttpError(400, 'Unknown action');
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const sessionId = requireSessionId(body.sessionId);
    const kind = parseKind(body.kind);
    if (kind === 'undo_send') {
      const undone = await undoPendingSend(user.uid, sessionId, { userEmail: user.email });
      const events = undone.ok ? undone.events : [...undone.events, { type: 'error' as const, text: undone.spoken }];
      return Response.json({ ok: undone.ok, message: undone.content, events, spoken: undone.spoken, outcome: undone.outcome });
    }
    const sink = new CollectSink();
    const result = await withAgentContext(
      {
        uid: user.uid,
        userEmail: user.email,
        userName: user.name,
        mode: parseMode(body.mode, sessionId.startsWith('voice:') ? 'voice' : 'text'),
        sessionId,
        sink,
        focusPatch: parseFocusPatch(body.focus),
        draftPatch: parseDraftPatch(body.draft),
      },
      async (ctx) => {
        try {
          return await runAction(ctx, kind, typeof body.text === 'string' ? body.text : '', parseBatchArgs(body));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          const message = errorText(e);
          ctx.emit({ type: 'error', text: message });
          return { content: `ERROR: ${message}` } satisfies ToolResult;
        }
      },
    );
    const ok = !result.content.startsWith('ERROR:');
    if (!ok && !sink.events.some((e) => e.type === 'error')) sink.events.push({ type: 'error', text: result.content.replace(/^ERROR:\s*/, '') });
    return Response.json({ ok, message: result.content, events: sink.events, ...(result.spoken ? { spoken: result.spoken } : {}) });
  } catch (e) {
    return errorResponse(e);
  }
}
