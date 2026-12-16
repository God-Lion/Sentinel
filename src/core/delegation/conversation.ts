/**
 * Multi-Agent Threaded Conversation Manager.
 *
 * Maintains isolated context threads where agents converse, hand off sub-tasks,
 * share findings, and escalate blockers to the human approval gate.
 */
import type {
  AgentConversation,
  ConversationMessage,
  ThreadStatus,
} from './types.js';

export interface CreateThreadOptions {
  title?: string;
  participants: string[];
  initialContext?: Record<string, unknown>;
  parentTaskId?: string;
}

export class ThreadManager {
  private readonly threads = new Map<string, AgentConversation>();

  /**
   * Creates a new multi-agent conversation thread.
   */
  createThread(options: CreateThreadOptions): AgentConversation {
    const threadId = `th_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const conversation: AgentConversation = {
      threadId,
      title: options.title || `Thread ${threadId}`,
      participants: Array.from(new Set(options.participants)),
      messages: [],
      context: { ...(options.initialContext || {}) },
      parentTaskId: options.parentTaskId,
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.threads.set(threadId, conversation);
    return conversation;
  }

  /**
   * Posts a message into a thread.
   */
  postMessage(
    threadId: string,
    message: Omit<ConversationMessage, 'id' | 'threadId' | 'timestamp'>
  ): ConversationMessage {
    const thread = this.threads.get(threadId);
    if (!thread) {
      throw new Error(`Thread "${threadId}" not found`);
    }

    if (thread.status === 'resolved') {
      throw new Error(`Cannot post message to resolved thread "${threadId}"`);
    }

    // Auto-register sender as participant if not already listed
    if (message.sender && !thread.participants.includes(message.sender)) {
      thread.participants.push(message.sender);
    }

    const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const fullMessage: ConversationMessage = {
      ...message,
      id: messageId,
      threadId,
      timestamp: Date.now(),
    };

    thread.messages.push(fullMessage);
    thread.updatedAt = Date.now();
    return fullMessage;
  }

  /**
   * Updates or merges keys in the thread's shared context.
   */
  updateContext(threadId: string, updates: Record<string, unknown>): Record<string, unknown> {
    const thread = this.threads.get(threadId);
    if (!thread) {
      throw new Error(`Thread "${threadId}" not found`);
    }

    thread.context = {
      ...thread.context,
      ...updates,
    };
    thread.updatedAt = Date.now();
    return thread.context;
  }

  /**
   * Retrieves a conversation thread by ID.
   */
  getThread(threadId: string): AgentConversation | undefined {
    return this.threads.get(threadId);
  }

  /**
   * Lists conversation threads with optional filtering.
   */
  listThreads(filter?: { status?: ThreadStatus; participant?: string }): AgentConversation[] {
    let result = Array.from(this.threads.values());

    if (filter?.status) {
      result = result.filter((t) => t.status === filter.status);
    }

    if (filter?.participant) {
      const p = filter.participant.toLowerCase();
      result = result.filter((t) => t.participants.some((agent) => agent.toLowerCase() === p));
    }

    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Resolves a conversation thread with an optional summary.
   */
  resolveThread(threadId: string, summary?: string): AgentConversation {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`Thread "${threadId}" not found`);

    if (summary) {
      this.postMessage(threadId, {
        sender: 'system',
        kind: 'response',
        content: `Thread resolved: ${summary}`,
      });
    }

    thread.status = 'resolved';
    thread.updatedAt = Date.now();

    return thread;
  }

  /**
   * Escalates a conversation thread for human approval.
   */
  escalateToHuman(threadId: string, reason: string): AgentConversation {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`Thread "${threadId}" not found`);

    thread.status = 'escalated';
    thread.updatedAt = Date.now();

    this.postMessage(threadId, {
      sender: 'system',
      kind: 'escalation',
      content: `Escalated for Human Approval: ${reason}`,
    });

    return thread;
  }
}

/** Singleton shared thread manager */
let sharedThreadManager: ThreadManager | undefined;

export function getSharedThreadManager(): ThreadManager {
  if (!sharedThreadManager) {
    sharedThreadManager = new ThreadManager();
  }
  return sharedThreadManager;
}
