/**
 * The proposals' side of the backend: the list the Improvements screen shows, one proposal with its diff, and a person's
 * decision on it. Proposals are about profiles, so these requests do not name the profile in use; the filter does.
 */
import { useImprovementStore, type ImprovementFilter, type ProposalDetail, type ProposalSummary } from '../hooks/useImprovementStore.js';
import type { ShadowReplayReport } from '../../core/improvement/shadow_eval.js';
import { readRunOutcome, type RunOutcome } from '../data/improvements.js';
import { ApiError, apiFetch, apiJson, errorMessage } from './apiClient.js';

import { ProfileBridge } from './profileApi.js';

export type Decision = 'approve' | 'reject' | 'rollback' | 'applied' | 'apply';

/** The profile that reviews the others; the server's `IMPROVER_PROFILE`. */
const IMPROVER_APP = 'improver';

const path = (id: number) => `/improvements/${id}`;

export const ImprovementBridge = {
  /** Loads the list for a filter. A server with self-improvement off (404) is a state, not an error. Never throws; a failure is recorded in the store. */
  async load(filter: ImprovementFilter = useImprovementStore.getState().filter): Promise<void> {
    const store = useImprovementStore.getState();
    if (store.status === 'idle') store.setStatus('loading');
    try {
      const query = filter === 'all' ? '' : `?status=${filter}`;
      const list = await apiJson<{ proposals: ProposalSummary[] }>(`/improvements${query}`, undefined, 'GET');
      useImprovementStore.getState().setList(list.proposals);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) useImprovementStore.getState().setStatus('off');
      else useImprovementStore.getState().setStatus(useImprovementStore.getState().proposals.length ? 'ready' : 'error', errorMessage(err));
    }
  },

  /** One proposal with its file text, diff and effect. Throws `ApiError`. */
  async open(id: number): Promise<ProposalDetail> {
    const detail = await apiJson<ProposalDetail>(path(id), undefined, 'GET');
    useImprovementStore.getState().setDetail(detail);
    return detail;
  },

  /** An engine tool proposal's patch, as text with the file name the server suggests. Throws `ApiError` (409 when there is no patch to apply). */
  async patch(id: number): Promise<{ name: string; text: string }> {
    const res = await apiFetch(`${path(id)}/patch`, undefined, 'GET');
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `proposal-${id}.patch`;
    return { name, text: await res.text() };
  },

  /** The agents (definition names) and workflows of a profile, to choose a target from. Throws `ApiError`. */
  async targets(profile: string): Promise<{ agents: string[]; workflows: string[] }> {
    const catalog = await apiJson<{ agents: Array<{ definition: string }>; workflows: Array<{ id: string }> }>('/catalog', undefined, 'GET', profile);
    return { agents: catalog.agents.map((a) => a.definition), workflows: catalog.workflows.map((w) => w.id) };
  },

  /**
   * Asks the improver to review `targetDirectory` and waits for it to finish. A proposal it makes shows up in the list, so the
   * list is read again. Resolves with the run's outcome; throws `ApiError` when the improver cannot be reached or the request is refused.
   * The run continues on the server if the page goes away.
   */
  async reflect(targetDirectory: string): Promise<RunOutcome> {
    const initiative = {
      initiativeId: `reflect-${Date.now().toString(36)}`,
      title: `Reflect on ${targetDirectory}`,
      description: `Review ${targetDirectory} from how recent runs went and propose an improvement.`,
      requestedBy: 'Reviewer',
      targetDirectory,
    };
    const res = await apiFetch('/initiatives', { initiative }, 'POST', IMPROVER_APP);
    const outcome = readRunOutcome(await res.text());
    await ImprovementBridge.load();
    return outcome;
  },

  /** Hot-reloads the improver profile on the backend without restarting the server. */
  async reloadImprover(): Promise<{ id: string; changed: boolean; loadedAt: string }> {
    const result = await ProfileBridge.reload(IMPROVER_APP);
    await ImprovementBridge.load();
    return result;
  },

  /**
   * Autonomously applies a proposal (level 1-4) with optional auto-restart and quality gate skip.
   */
  async apply(
    id: number,
    options: { autoRestart?: boolean; skipQualityGate?: boolean; note?: string; decidedBy?: string } = {}
  ): Promise<ProposalSummary> {
    const { proposal } = await apiJson<{ proposal: ProposalSummary }>(`${path(id)}/apply`, {
      decidedBy: options.decidedBy ?? 'Reviewer',
      note: options.note?.trim() || undefined,
      autoRestart: options.autoRestart === true,
      skipQualityGate: options.skipQualityGate === true,
    });
    const { newContent: _content, ...summary } = proposal as ProposalSummary & { newContent?: string };
    useImprovementStore.getState().put(summary);
    return summary;
  },

  async getShadowEval(id: number): Promise<ShadowReplayReport | null> {
    const res = await apiJson<{ report: ShadowReplayReport | null }>(`${path(id)}/shadow-eval`, undefined, 'GET');
    return res.report;
  },

  async shadowEval(id: number, limit = 10): Promise<ShadowReplayReport> {
    const res = await apiJson<{ report: ShadowReplayReport }>(`${path(id)}/shadow-eval`, { limit }, 'POST');
    return res.report;
  },

  /** Throws `ApiError` with the server's reason when the decision is refused (the file moved on, already decided...). */
  async decide(
    id: number,
    decision: Decision,
    note: string,
    options?: { autoRestart?: boolean; skipQualityGate?: boolean }
  ): Promise<ProposalSummary> {
    if (decision === 'apply') {
      return this.apply(id, { note, autoRestart: options?.autoRestart, skipQualityGate: options?.skipQualityGate });
    }
    const { proposal } = await apiJson<{ proposal: ProposalSummary }>(`${path(id)}/${decision}`, {
      decidedBy: 'Reviewer',
      ...(note.trim() && { note: note.trim() }),
    });
    // The server answers with the whole proposal; the list keeps the summary
    const { newContent: _content, ...summary } = proposal as ProposalSummary & { newContent?: string };
    useImprovementStore.getState().put(summary);
    return summary;
  },
};
