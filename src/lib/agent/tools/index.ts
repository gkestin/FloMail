/**
 * Tool registry for the v2 brain. Every tool runs on the server with the
 * user's Gmail token (ctx.accessToken) and emits UI events through ctx.emit.
 */
import type { AgentMode, AgentTool } from '../types';
import { archiveEmailTool, moveToInboxTool, starEmailTool, undoLastActionTool, unstarEmailTool } from './actions';
import { discardDraftTool, getDraftContentTool, prepareDraftTool, updateDraftTool } from './draft';
import { goToInboxTool, goToNextEmailTool, goToPreviousEmailTool, openThreadTool } from './navigate';
import { getEmailContentTool, getSessionLedgerTool, showSummaryTool } from './read';
import { browseUrlTool, searchEmailsTool, webSearchTool } from './search';
import { sendEmailTool, undoSendTool } from './send';
import { snoozeEmailTool, unsnoozeEmailTool } from './snooze';

export const ALL_TOOLS: AgentTool[] = [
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
  getEmailContentTool,
  getDraftContentTool,
  showSummaryTool,
  searchEmailsTool,
  webSearchTool,
  browseUrlTool,
  getSessionLedgerTool,
];

const BY_NAME = new Map(ALL_TOOLS.map((t) => [t.name, t]));

export function getTool(name: string): AgentTool | undefined {
  return BY_NAME.get(name);
}

export function toolsForMode(mode: AgentMode): AgentTool[] {
  return ALL_TOOLS.filter((t) => !t.modes || t.modes.includes(mode));
}

export function statusLabelFor(tool: AgentTool, args: Record<string, unknown>): string {
  return typeof tool.statusLabel === 'function' ? tool.statusLabel(args) : tool.statusLabel;
}

export interface ProviderToolSpec {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; [key: string]: unknown };
}

/** Anthropic `tools` parameter shape (also usable for OpenAI function specs). */
export function toAnthropicTools(tools: AgentTool[]): ProviderToolSpec[] {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: { ...t.input_schema } }));
}
