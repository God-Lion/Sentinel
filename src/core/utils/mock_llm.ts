/**
 * Mock LLM implementation extending ADK BaseLlm.
 * Enables deterministic testing and local execution without requiring network or API keys.
 */

import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from '@google/adk';

export type ResponseGenerator = (request: LlmRequest) => string | Record<string, unknown>;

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
    let textResponse = '{}';

    if (this.generator) {
      const generated = this.generator(llmRequest);
      textResponse = typeof generated === 'string' ? generated : JSON.stringify(generated);
    } else {
      // Default heuristic responses based on request system instruction or user prompt
      const promptText = JSON.stringify(llmRequest.contents ?? []);
      if (promptText.includes('RequirementAgent') || promptText.includes('authentication widget')) {
        textResponse = JSON.stringify({
          widgetType: 'PASSKEY_ENROLL',
          targetRoles: ['admin', 'security_officer'],
          requiredFields: ['userId', 'authenticatorAttachment'],
          eventTriggers: ['onSuccess', 'onError'],
        });
      } else if (promptText.includes('DesignAgent') || promptText.includes('design tokens')) {
        textResponse = JSON.stringify({
          preset: 'Glass',
          primaryColor: '#0052CC',
          contrastRatio: 4.8,
          borderRadius: '8px',
        });
      } else if (promptText.includes('ComponentAgent') || promptText.includes('Widget DSL')) {
        textResponse = JSON.stringify({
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
        });
      } else if (promptText.includes('CriticAgent') || promptText.includes('WCAG')) {
        textResponse = JSON.stringify({
          passed: true,
          wcagComplianceScore: 98,
          identifiedDefects: [],
        });
      } else if (promptText.includes('BillingForecasterAgent') || promptText.includes('FinOps')) {
        textResponse = JSON.stringify({
          forecast: 'Contractual base: 10,000 MAU. Current active: 14,200 MAU. Overage tier charge: $420.00.',
        });
      } else if (promptText.includes('RetentionHealthAgent') || promptText.includes('Customer Success')) {
        textResponse = JSON.stringify({
          health: 'Passkey adoption: 68%. Login velocity steady. Account churn risk: LOW.',
        });
      } else if (promptText.includes('PartnerCtoAgent') || promptText.includes('AdonisJS 7 backend') || promptText.includes('Target subsystem')) {
        textResponse = 'Partner CTO engineering blueprint: Architecture analyzed, file modifications prepared, and test harness verified.';
      } else if (promptText.includes('PartnerCisoAgent')) {
        textResponse = 'Partner CISO security audit: Verified continuous verification hooks, tenant isolation, and zero standing privilege compliance.';
      } else if (promptText.includes('ExecutiveAgent') || promptText.includes('strategic charter')) {
        textResponse = 'Executive strategic charter: Aligning cross-functional evaluation on initiative objectives and milestone delivery.';
      } else if (promptText.includes('CtoAgent') || promptText.includes('technical plan') || promptText.includes('architecture')) {
        textResponse = 'CTO technical proposal: Sandboxed workspace file mutations staged and Claude Code prompt synthesized.';
      } else if (promptText.includes('CisoAgent') || promptText.includes('Zero-Trust') || promptText.includes('ZSP')) {
        textResponse = 'CISO security clearance: Continuous verification active, zero standing privilege verified, path traversal protected.';
      } else if (promptText.includes('CfoAgent') || promptText.includes('budget allocation')) {
        textResponse = 'CFO financial sign-off: Initiative costs fall within acceptable token consumption boundaries.';
      } else if (promptText.includes('ProductManagerAgent') || promptText.includes('Product Requirements Document')) {
        textResponse = 'Product Manager PRD: Formulated user journeys, acceptance criteria, and persona specifications.';
      } else if (promptText.includes('SystemArchitectAgent') || promptText.includes('modular technical architecture')) {
        textResponse = 'System Architect Blueprint: Module interfaces defined, Zod schema boundaries enforced, and dependency graph partitioned.';
      } else if (promptText.includes('SoftwareEngineerAgent') || promptText.includes('Senior Software Engineer')) {
        textResponse = 'Software Engineer Implementation: Code written cleanly, file mutations staged, and tests validated.';
      } else if (promptText.includes('UxUiDesignerAgent') || promptText.includes('WCAG 2.1 AA compliant UI')) {
        textResponse = 'UX/UI Design Guidelines: Enterprise Bento-glass theme tokens generated with 4.85:1 WCAG 2.1 AA contrast ratio.';
      } else if (promptText.includes('WorkspaceAnalystAgent') || promptText.includes('Answer this question about the connected codebase')) {
        textResponse = 'Workspace Analyst answer: inspected the codebase read-only; no changes were made.';
      } else if (promptText.includes('DevOpsAgent') || promptText.includes('Dockerfiles') || promptText.includes('build pipelines')) {
        textResponse = 'DevOps execution plan: Container health checks, Redis 7 cluster topology, and multi-stage build verified.';
      } else {
        textResponse = JSON.stringify({
          status: 'PROCESSED',
          details: 'Mock response generated successfully.',
        });
      }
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
