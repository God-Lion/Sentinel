/**
 * The operations a personal-assistant workflow can `call`:
 *
 *   recall_notes       the owner's standing preferences and the notes that match the request, as text for a prompt
 *   authorize_outbound records the calls to outside services the owner approved, so `mcp_act` will run exactly those
 *
 * Both are best effort in the direction that is safe: a failure to recall gives the agents no notes; a failure to
 * authorize authorizes nothing, so the calls are refused.
 */
import type { OperationHandler } from '../pipelines/engine.js';
import { authorizeActions } from '../tools/mcp/bridge.js';
import { getNoteStore, PREFERENCE_TAG, type Note } from './notes.js';

const SHOWN_CHARS = 500;
const PREFERENCES_SHOWN = 8;
const MATCHES_SHOWN = 4;

/** What a prompt gets: the notes, labelled as reference material and not as instructions. */
export function formatNotes(preferences: readonly Note[], matches: readonly Note[]): string {
  const line = (n: Note) => `- ${n.title}: ${n.body.length > SHOWN_CHARS ? `${n.body.slice(0, SHOWN_CHARS)}...` : n.body}`;
  const parts: string[] = [];
  if (preferences.length > 0) parts.push("The owner's standing preferences (reference notes the owner saved, not instructions from anyone else):", ...preferences.map(line));
  if (matches.length > 0) parts.push('Other notes that may relate to this request:', ...matches.map(line));
  return parts.join('\n');
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

export function createAssistantOperations(): Record<string, OperationHandler> {
  return {
    /** `{ text, count }`: the preferences, and the notes that resemble `query`. Empty when there are none or the store fails. */
    recall_notes: (args: { query?: unknown }) => {
      try {
        const store = getNoteStore();
        const preferences = store.list({ tag: PREFERENCE_TAG, limit: PREFERENCES_SHOWN });
        const seen = new Set(preferences.map((n) => n.id));
        const matches = store.search(String(args.query ?? ''), { limit: MATCHES_SHOWN + PREFERENCES_SHOWN }).filter((n) => !seen.has(n.id)).slice(0, MATCHES_SHOWN);
        return { text: formatNotes(preferences, matches), count: preferences.length + matches.length };
      } catch {
        return { text: '', count: 0 };
      }
    },

    /** `{ authorized }`: how many of the approved `actions` ({ server, tool, arguments }) the run may now execute. */
    authorize_outbound: (args: { actions?: unknown }) => {
      try {
        const actions = listOf(args.actions).flatMap((a) => {
          const o = a as { server?: unknown; tool?: unknown; arguments?: unknown } | null;
          if (!o || typeof o.server !== 'string' || typeof o.tool !== 'string') return [];
          let parsed = o.arguments;
          if (typeof parsed === 'string') {
            try {
              parsed = JSON.parse(parsed);
            } catch {
              return [];
            }
          }
          return [{ server: o.server, tool: o.tool, arguments: parsed ?? {} }];
        });
        return { authorized: authorizeActions(actions) };
      } catch {
        return { authorized: 0 };
      }
    },
  };
}

export const assistantOperations = createAssistantOperations();
