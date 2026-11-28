/**
 * Tool registry for the v2 brain. Every tool runs on the server with the
 * user's Gmail token (ctx.accessToken) and emits UI events through ctx.emit.
 */
import type { AgentMode, AgentSession, AgentTool } from '../types';
import { INTELLIGENCE_TOOLS } from '@/lib/intelligence/tools';
import { archiveEmailTool, moveToInboxTool, starEmailTool, undoLastActionTool, unstarEmailTool } from './actions';
import { discardDraftTool, getDraftContentTool, prepareDraftTool, updateDraftTool } from './draft';
import { goToInboxTool, goToNextEmailTool, goToPreviousEmailTool, openThreadTool } from './navigate';
import { getEmailContentTool, getSessionLedgerTool, showPassageTool, showSummaryTool } from './read';
import { readDraftAloudTool, readEmailAloudTool } from './read-aloud';
import { setVoicePreferenceTool } from './preference';
import { recallSessionTool } from './recall';
import { browseUrlTool, searchEmailsTool, webSearchTool } from './search';
import { sendEmailTool, undoSendTool } from './send';
import { snoozeEmailTool, unsnoozeEmailTool } from './snooze';
import { invalidActionTool, invalidRefTool, V2_TOOLS, type ToolsetId } from './v2';
import { archiveRowsTool, catchUpTool, closeResultsTool, goBackTool, openRefTool, resultsMoreTool, searchMailRunTool } from './results';
import { archiveThreadsTool, unsubscribeEmailTool } from './unsubscribe';
import { followUpEmailTool, labelEmailTool, listVipsTool, setVipTool, unlabelEmailTool } from './filing';
import { markReadTool, markUnreadTool } from './actions';
import { openPageTool, readPageTool, webRunTool } from './web';

/** Core brain tools (mail actions, drafts, navigation, search). */
const BRAIN_TOOLS: AgentTool[] = [
  prepareDraftTool,
  updateDraftTool,
  discardDraftTool,
  sendEmailTool,
  undoSendTool,
  archiveEmailTool,
  moveToInboxTool,
  starEmailTool,
  unstarEmailTool,
  snoozeEmailTool,
  unsnoozeEmailTool,
  undoLastActionTool,
  goToNextEmailTool,
  goToPreviousEmailTool,
  goToInboxTool,
  openThreadTool,
  readEmailAloudTool,
  readDraftAloudTool,
  getEmailContentTool,
  getDraftContentTool,
  showSummaryTool,
  searchEmailsTool,
  webSearchTool,
  browseUrlTool,
  getSessionLedgerTool,
  recallSessionTool,
  setVoicePreferenceTool,
];

/** Inbox-level intelligence (brief, triage, waiting-on, batch, contacts, style). */
function dedupeByName(...lists: AgentTool[][]): AgentTool[] {
  const seen = new Set<string>();
  const out: AgentTool[] = [];
  for (const list of lists) {
    for (const tool of list) {
      if (seen.has(tool.name)) continue; // first registration wins (brain tools come first)
      seen.add(tool.name);
      out.push(tool);
    }
  }
  return out;
}

/** Code-only tools of the tools layer (reflexes, card actions, offers, v2 routes); never offered as themselves. */
const INTERNAL_TOOLS: AgentTool[] = [invalidRefTool, invalidActionTool, archiveRowsTool, searchMailRunTool, catchUpTool, openRefTool, goBackTool, resultsMoreTool, closeResultsTool, unsubscribeEmailTool, archiveThreadsTool, labelEmailTool, unlabelEmailTool, markReadTool, markUnreadTool, followUpEmailTool, setVipTool, listVipsTool, webRunTool, openPageTool, readPageTool, showPassageTool];

/** The v1 set, exactly as before the consolidation (the bake-off baseline). */
export const ALL_TOOLS: AgentTool[] = dedupeByName(BRAIN_TOOLS, INTELLIGENCE_TOOLS);

const BY_NAME = new Map(dedupeByName(ALL_TOOLS, INTERNAL_TOOLS, V2_TOOLS).map((t) => [t.name, t]));

/** Any tool by name: v1, internal, or a v2 facade. */
export function getTool(name: string): AgentTool | undefined {
  return BY_NAME.get(name);
}

/** The tools the model is offered: the v1 list (default) or the consolidated v2 list (TOOLSET=v2). */
export function toolsForMode(mode: AgentMode, toolset: ToolsetId = 'v1'): AgentTool[] {
  return (toolset === 'v2' ? V2_TOOLS : ALL_TOOLS).filter((t) => !t.modes || t.modes.includes(mode));
}

export interface ResolvedCall {
  /** The tool that runs (internal). */
  tool: AgentTool;
  /** Its name — what code keyed by tool names looks at. */
  name: string;
  args: Record<string, unknown>;
}

/** A call as the model (or a reflex) made it → the internal call that implements it (a v2 facade's route; else itself). */
export function resolveCall(name: string, args: Record<string, unknown>, session?: AgentSession, tz?: string): ResolvedCall | null {
  let tool = getTool(name);
  let current = { name, args };
  for (let hops = 0; tool?.route && hops < 3; hops++) {
    current = tool.route(current.args, { session, tz });
    tool = getTool(current.name);
  }
  return tool && !tool.route ? { tool, name: current.name, args: current.args } : null;
}

/** The internal name a call stands for (no session: refs unresolved) — for code keyed by tool names. */
export function internalName(name: string, args: Record<string, unknown>): string {
  return resolveCall(name, args)?.name ?? name;
}

export function statusLabelFor(tool: AgentTool, args: Record<string, unknown>): string {
  return typeof tool.statusLabel === 'function' ? tool.statusLabel(args) : tool.statusLabel;
}

export interface ProviderToolSpec {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; [key: string]: unknown };
  /** Anthropic strict tool use: the arguments always match the schema (mutating v2 tools, §2). */
  strict?: boolean;
}

/** Anthropic `tools` parameter shape (also usable for OpenAI function specs). `strict` is passed through. */
export function toAnthropicTools(tools: AgentTool[]): ProviderToolSpec[] {
  // `strict` is OFF unless TOOLS_STRICT=on. Measured live on Haiku 5.5 (2026-11-28, 187-case corpus, v2):
  // strict p50 to the first tool ≈ 850–880 ms, non-strict ≈ 550 ms, accuracy 163–164 vs 161/187 and
  // zero wrong mutations either way. The tools validate their arguments, so voice keeps the 300 ms.
  const strictOn = (typeof process === 'undefined' ? undefined : process.env?.TOOLS_STRICT) === 'on';
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: { ...t.input_schema }, ...(t.strict && strictOn ? { strict: true } : {}) }));
}
