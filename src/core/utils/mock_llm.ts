/**
 * Mock LLM implementation extending ADK BaseLlm.
 * Enables deterministic testing and local execution without requiring network or API keys.
 */

import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from '@google/adk';

export type ResponseGenerator = (request: LlmRequest) => string | Record<string, unknown>;

const DEFAULT_MOCK_RESPONSES: ReadonlyArray<{ patterns: readonly string[]; response: string | Record<string, unknown> }> = [
  {
    patterns: ['RequirementAgent', 'authentication widget'],
    response: {
      widgetType: 'PASSKEY_ENROLL',
      targetRoles: ['admin', 'security_officer'],
      requiredFields: ['userId', 'authenticatorAttachment'],
      eventTriggers: ['onSuccess', 'onError'],
    },
  },
  {
    patterns: ['DesignAgent', 'design tokens'],
    response: { preset: 'Glass', primaryColor: '#0052CC', contrastRatio: 4.8, borderRadius: '8px' },
  },
  {
    patterns: ['ComponentAgent', 'Widget DSL'],
    response: {
      dslVersion: '2.0',
      rootComponent: 'PasskeyEnrollmentCard',
      componentTree: {
        type: 'Box',
        props: { sx: { backdropFilter: 'blur(10px)', p: 3 } },
        children: [
          { type: 'Typography', props: { variant: 'h6', text: 'Enroll Passkey' } },
          { type: 'Button', props: { variant: 'contained', label: 'Register Device' } },
        ],
      },
      bindings: ['user.webauthn.register'],
    },
  },
  { patterns: ['CriticAgent', 'WCAG'], response: { passed: true, wcagComplianceScore: 98, identifiedDefects: [] } },
  {
    patterns: ['BillingForecasterAgent', 'FinOps'],
    response: { forecast: 'Contractual base: 10,000 MAU. Current active: 14,200 MAU. Overage tier charge: $420.00.' },
  },
  {
    patterns: ['RetentionHealthAgent', 'Customer Success'],
    response: { health: 'Passkey adoption: 68%. Login velocity steady. Account churn risk: LOW.' },
  },
  {
    patterns: ['PartnerCtoAgent', 'AdonisJS 7 backend', 'Target subsystem'],
    response: 'Partner CTO engineering blueprint: Architecture analyzed, file modifications prepared, and test harness verified.',
  },
  {
    patterns: ['PartnerCisoAgent'],
    response: 'Partner CISO security audit: Verified continuous verification hooks, tenant isolation, and zero standing privilege compliance.',
  },
  {
    patterns: ['ExecutiveAgent', 'strategic charter'],
    response: 'Executive strategic charter: Aligning cross-functional evaluation on initiative objectives and milestone delivery.',
  },
  {
    patterns: ['CtoAgent', 'technical plan', 'architecture'],
    response: 'CTO technical proposal: Sandboxed workspace file mutations staged and Claude Code prompt synthesized.',
  },
  {
    patterns: ['CisoAgent', 'Zero-Trust', 'ZSP'],
    response: 'CISO security clearance: Continuous verification active, zero standing privilege verified, path traversal protected.',
  },
  {
    patterns: ['CfoAgent', 'budget allocation'],
    response: 'CFO financial sign-off: Initiative costs fall within acceptable token consumption boundaries.',
  },
  {
    patterns: ['ProductManagerAgent', 'Product Requirements Document'],
    response: 'Product Manager PRD: Formulated user journeys, acceptance criteria, and persona specifications.',
  },
  {
    patterns: ['SystemArchitectAgent', 'modular technical architecture'],
    response: 'System Architect Blueprint: Module interfaces defined, Zod schema boundaries enforced, and dependency graph partitioned.',
  },
  {
    patterns: ['SoftwareEngineerAgent', 'Senior Software Engineer'],
    response: 'Software Engineer Implementation: Code written cleanly, file mutations staged, and tests validated.',
  },
  {
    patterns: ['UxUiDesignerAgent', 'WCAG 2.1 AA compliant UI'],
    response: 'UX/UI Design Guidelines: Enterprise Bento-glass theme tokens generated with 4.85:1 WCAG 2.1 AA contrast ratio.',
  },
  {
    patterns: ['WorkspaceAnalystAgent', 'Answer this question about the connected codebase'],
    response: 'Workspace Analyst answer: inspected the codebase read-only; no changes were made.',
  },
  {
    patterns: ['DevOpsAgent', 'Dockerfiles', 'build pipelines'],
    response: 'DevOps execution plan: Container health checks, Redis 7 cluster topology, and multi-stage build verified.',
  },
];

function resolveDefaultMockResponse(promptText: string): string {
  for (const entry of DEFAULT_MOCK_RESPONSES) {
    if (entry.patterns.some((p) => promptText.includes(p))) {
      return typeof entry.response === 'string' ? entry.response : JSON.stringify(entry.response);
    }
  }
  return JSON.stringify({ status: 'PROCESSED', details: 'Mock response generated successfully.' });
}

export class MockLlm extends BaseLlm {
  private generator?: ResponseGenerator;

  constructor(modelName: string = 'mock-llm', generator?: ResponseGenerator) {
    super({ model: modelName });
    this.generator = generator;
  }

  setGenerator(generator: ResponseGenerator): void {
    this.generator = generator;
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
    _stream?: boolean,
    _abortSignal?: AbortSignal
  ): AsyncGenerator<LlmResponse, void> {
    let textResponse: string;
    if (this.generator) {
      const generated = this.generator(llmRequest);
      textResponse = typeof generated === 'string' ? generated : JSON.stringify(generated);
    } else {
      textResponse = resolveDefaultMockResponse(JSON.stringify(llmRequest.contents ?? []));
    }

    const response: LlmResponse = {
      content: {
        role: 'model',
        parts: [{ text: textResponse }],
      },
      turnComplete: true,
    };

    yield response;
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live bidirectional connection not implemented in MockLlm');
  }
}
