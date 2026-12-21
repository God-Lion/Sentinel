import { SECONDARY_SLM_MODEL } from '../config/env.js';

export interface ConversationTurn {
  role: string;
  content: string;
}

export interface SynthesizedTask {
  title: string;
  description: string;
  targetDirectory: string;
  assignee: string;
}

export type TaskDispatchFn = (
  prompt: string,
  options: {
    lane: 'decision';
    preferSecondary: boolean;
    systemPrompt: string;
    directResponse: boolean;
    temperature: number;
    maxTokens: number;
    timeoutMs: number;
  }
) => Promise<{ content: string }>;

/**
 * Prompts active SLM (Primary LM Studio or Secondary Ollama fallback) with conversation history
 * to extract structured task attributes (title, description, targetDirectory, assignee).
 */
export async function synthesizeTaskWithDispatcher(
  dispatch: TaskDispatchFn,
  history: ConversationTurn[],
  hint?: string
): Promise<SynthesizedTask> {
  const historyText =
    history.length > 0
      ? history.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n')
      : hint || 'General engineering discussion';

  const systemPrompt = [
    'You are the coordinator of the Personal Assistant and task synthesis lead.',
    'Analyze the conversation history and extract a structured task for the Task Board.',
    '',
    'From the conversation history below, extract:',
    '1. Title: A concise, imperative task title (< 80 chars, e.g. "Refactor auth middleware to support PKCE" or "Research flight options to Berlin")',
    '2. Description: Background context, scope of changes or investigation, and clear acceptance criteria',
    '3. Target Directory: Relevant folder (e.g. "src", "notes", or specific subfolder) or "src"',
    '4. Assignee: Best suited agent from the assistant profile ("coordinator", "researcher", "communications", or "team", or specialized agents if technical)',
    '',
    'Respond ONLY with valid JSON in this exact structure:',
    '{',
    '  "title": string,',
    '  "description": string,',
    '  "targetDirectory": string,',
    '  "assignee": string',
    '}',
  ].join('\n');

  const slmModel = process.env.PRIMARY_SLM_MODEL || process.env.WORKER_SLM_MODEL;
  const secModel = process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  const synthProvider = (process.env.SYNTHESIZE_SLM_PROVIDER || 'auto').trim().toLowerCase();
  const preferSecondary = synthProvider !== 'primary' && Boolean(secModel && !/^(off|false|0|none)$/i.test(secModel));
  const isMocked = (globalThis.fetch as any)?._isMockFunction === true || (globalThis.fetch as any)?.mock !== undefined;
  const shouldCallModel = (!process.env.VITEST || isMocked) && slmModel && !/^(off|false|0|none)$/i.test(slmModel);

  if (shouldCallModel) {
    try {
      const result = await dispatch(
        `Conversation History:\n${historyText}\n\nTask Extraction Directive:\nExtract the software engineering task as JSON.`,
        {
          lane: 'decision',
          preferSecondary,
          systemPrompt,
          directResponse: true,
          temperature: 0.2,
          maxTokens: 500,
          timeoutMs: process.env.VITEST ? 1500 : 8000,
        }
      );

      const jsonMatch = result.content.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.title && parsed.description) {
          return {
            title: String(parsed.title).slice(0, 80).trim(),
            description: String(parsed.description).trim(),
            targetDirectory: String(parsed.targetDirectory || 'src').trim(),
            assignee: String(parsed.assignee || 'software-engineer').trim(),
          };
        }
      }
    } catch (err) {
      console.warn(
        '[SLM Dispatcher] Task synthesis via model failed, falling back to deterministic heuristic synthesis:',
        err
      );
    }
  }

  return fallbackTaskSynthesis(history, hint);
}

export function fallbackTaskSynthesis(
  history: Array<{ role: string; content: string }>,
  hint?: string
): SynthesizedTask {
  const substantive = history.filter(
    (m) =>
      m.role === 'user' &&
      !m.content.trim().startsWith('/') &&
      !/\b(?:transform|convert|turn)\s+.*task\b/i.test(m.content)
  );
  const primaryMsg = substantive[substantive.length - 1]?.content || substantive[0]?.content || hint || 'Engineering task';

  const firstLine = primaryMsg.split('\n')[0].replace(/^(we need to|please|can you|let's)\s+/i, '').trim();
  const rawTitle = firstLine.length > 0 ? firstLine : 'Engineering task from conversation';
  const title = (rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1)).slice(0, 80);

  const backgroundSummary = history
    .map((m) => `• ${m.role === 'user' ? 'Collaborator' : 'Assistant'}: ${m.content}`)
    .join('\n');

  const dirMatch = primaryMsg.match(/\b(src\/[a-zA-Z0-9_\-\/]+)\b/);
  const targetDirectory = dirMatch ? dirMatch[1] : 'src';

  let assignee = 'coordinator';
  if (/\b(deploy|docker|k8s|cloud|pipeline|ci|cd|infrastructure|infra)\b/i.test(primaryMsg)) {
    assignee = 'dev-ops';
  } else if (/\b(architect|architecture|design|pattern|ontology|domain)\b/i.test(primaryMsg)) {
    assignee = 'lead-architect';
  } else if (/\b(look\s*up|research|find|search|compare|market|pricing|options|sources)\b/i.test(primaryMsg)) {
    assignee = 'researcher';
  } else if (/\b(draft|email|write|mail|message|invite|invitation|calendar|schedule|meeting)\b/i.test(primaryMsg)) {
    assignee = 'communications';
  } else if (/\b(refactor|code|bug|fix|middleware|api|backend|frontend|ts|js|unit\s*test)\b/i.test(primaryMsg)) {
    assignee = 'software-engineer';
  }

  const description = [
    `### Background & Objectives`,
    primaryMsg,
    '',
    `### Discussion Context`,
    backgroundSummary || 'Synthesized directly from conversation turns.',
    '',
    `### Acceptance Criteria`,
    `1. Implement required modifications in ${targetDirectory}.`,
    `2. Validate with automated unit and integration tests.`,
    `3. Ensure pipeline passes without regressions.`,
  ].join('\n');

  return { title, description, targetDirectory, assignee };
}
