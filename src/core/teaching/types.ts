/**
 * Types and interfaces for the Visual Teaching & Macro Compiler subsystem.
 *
 * Enables no-code user demonstrations, natural language workflow synthesis,
 * action coalescing, and ADK pipeline YAML code generation.
 */

export type TeachingActionType =
  | 'navigate'
  | 'click'
  | 'type'
  | 'scroll'
  | 'extract'
  | 'wait'
  | 'keypress'
  | 'custom';

export type SelectorStrategy =
  | 'id'
  | 'data-testid'
  | 'name'
  | 'aria-label'
  | 'css'
  | 'xpath'
  | 'text'
  | 'role';

export interface ElementDescriptor {
  selector: string;
  strategy?: SelectorStrategy;
  text?: string;
  tag?: string;
  id?: string;
  name?: string;
  placeholder?: string;
  ariaLabel?: string;
  role?: string;
}

export interface RecordedStep {
  id: string;
  type: TeachingActionType;
  target?: ElementDescriptor;
  url?: string;
  value?: string;
  key?: string;
  durationMs?: number;
  screenshot?: string;
  timestamp: number;
  description?: string;
  parameterized?: boolean;
  parameterName?: string;
  defaultValue?: string;
}

export type RecordingStatus = 'idle' | 'recording' | 'paused' | 'stopped';

export interface RecordingSession {
  id: string;
  name: string;
  status: RecordingStatus;
  url?: string;
  steps: RecordedStep[];
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowInputParam {
  name: string;
  type: 'string' | 'number' | 'boolean';
  description: string;
  defaultValue?: unknown;
  required?: boolean;
}

export interface WorkflowStepDefinition {
  id: string;
  name: string;
  tool: string;
  args: Record<string, unknown>;
  access?: 'read' | 'write' | 'act';
  description?: string;
}

export interface CompiledWorkflow {
  name: string;
  description: string;
  schedule?: {
    cron?: string;
    human?: string;
  };
  inputs: WorkflowInputParam[];
  steps: WorkflowStepDefinition[];
  yaml: string;
  schemaVersion: string;
}

export interface TaskTemplate {
  id: string;
  title: string;
  description: string;
  category: 'browser' | 'saas' | 'automation' | 'extraction';
  defaultSteps: RecordedStep[];
  sampleNlPrompt: string;
  tags: string[];
}

export interface NlParseResult {
  title: string;
  description: string;
  schedule?: {
    cron?: string;
    human?: string;
  };
  steps: RecordedStep[];
  confidence: number;
  detectedTools: string[];
  error?: string;
}

export interface CompilerOptions {
  autoParameterize?: boolean;
  includeScreenshots?: boolean;
  targetProfile?: string;
}
