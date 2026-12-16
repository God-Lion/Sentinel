/**
 * Hybrid model turn orchestrator: runs turns on local SLM with tight watchdog constraints,
 * dynamically escalating to Frontier on timeout, stall, or explicit escalation.
 */
import { EscalationRequestedError } from '../tools/escalation.js';
import { resolveFrontierProvider, modelForProvider } from './router.js';
import { isOfflineLocalOnly } from '../preferences/store.js';
import type { ModelTurnOptions } from './types.js';

export { type ModelTurnOptions };

export class HybridModelOrchestrator {
  private localTimeoutMs = Number(process.env.PRIMARY_SLM_TIMEOUT_MS || 20000); // 20s ceiling

  async executeTurn(agent: any, input: any): Promise<any> {
    const defaultProvider = isOfflineLocalOnly() ? 'local' : (process.env.LLM_PROVIDER || 'gemini');

    // If default is already frontier, run directly
    if (defaultProvider !== 'local') {
      return await (typeof agent.run === 'function' ? agent.run(input) : agent(input));
    }

    // Try local SLM execution under tight watchdog constraints
    try {
      const localPromise = typeof agent.run === 'function' ? agent.run(input) : agent(input);
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('LOCAL_SLM_TIMEOUT')), this.localTimeoutMs)
      );

      return await Promise.race([localPromise, timeoutPromise]);
    } catch (err: any) {
      if (isOfflineLocalOnly()) {
        throw err;
      }
      const isEscalation =
        err instanceof EscalationRequestedError ||
        (err instanceof Error &&
          (err.name === 'EscalationRequestedError' ||
            err.message.includes('Escalation to frontier model requested')));
      const isTimeout = err.message === 'LOCAL_SLM_TIMEOUT' || err.message?.includes('timed out');
      const isUnresponsive = err.message?.includes('returned no text');

      if (isEscalation || isTimeout || isUnresponsive) {
        const targetProvider = resolveFrontierProvider();
        const reason = isEscalation
          ? (err as any).reason || 'Escalation requested'
          : 'Local SLM timed out / stalled without generating tokens';
        console.warn(`[ModelRouter] ⚡ Escalating turn to Frontier Model (${targetProvider}): ${reason}`);

        // Dynamically rebind the turn to Frontier
        return await this.fallbackToFrontier(agent, input, targetProvider);
      }

      throw err;
    }
  }

  private async fallbackToFrontier(agent: any, input: any, provider: 'gemini' | 'deepseek' | 'anthropic' = resolveFrontierProvider()): Promise<any> {
    if (provider === 'deepseek') {
      agent.model = modelForProvider('deepseek');
    } else if (provider === 'anthropic') {
      agent.model = modelForProvider('anthropic');
    } else {
      const frontierModelName = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
      // Temporarily switch model provider to Gemini for this execution context
      if (agent?.library && typeof agent.library.resolveFrontierModel === 'function') {
        agent.model = agent.library.resolveFrontierModel(frontierModelName);
      } else if (agent) {
        agent.model = frontierModelName;
      }
    }
    return await (typeof agent?.run === 'function' ? agent.run(input) : agent(input));
  }
}
