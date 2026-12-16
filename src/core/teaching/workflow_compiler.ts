/**
 * Demonstration-to-Workflow Compiler.
 *
 * Transforms human interaction traces (recorded steps) into parameterized,
 * reproducible pipeline definitions and valid YAML specifications.
 */
import { stringify as stringifyYaml } from 'yaml';
import type {
  RecordedStep,
  CompiledWorkflow,
  WorkflowInputParam,
  WorkflowStepDefinition,
  CompilerOptions,
} from './types.js';

export class WorkflowCompiler {
  /**
   * Compiles recorded steps into a structured workflow and formatted pipeline YAML.
   */
  compile(
    workflowName: string,
    description: string,
    steps: RecordedStep[],
    options: CompilerOptions = {}
  ): CompiledWorkflow {
    const inputs: WorkflowInputParam[] = [];
    const workflowSteps: WorkflowStepDefinition[] = [];
    const seenParamNames = new Set<string>();

    const safeName = workflowName
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '') || 'taught_macro';

    let stepIndex = 1;

    for (const step of steps) {
      const stepDef = this.compileStep(step, stepIndex++, options, inputs, seenParamNames);
      if (stepDef) {
        workflowSteps.push(stepDef);
      }
    }

    // Build the YAML document structure
    const docObject = {
      version: 1,
      name: safeName,
      description: description || `Automated workflow compiled from user demonstration of "${workflowName}"`,
      audit: {
        tenant: 'default',
        workflow: `${safeName}_workflow`,
        actor: 'system:macro_runner',
      },
      inputs: inputs.map((inp) => ({
        name: inp.name,
        type: inp.type,
        description: inp.description,
        default: inp.defaultValue,
        required: inp.required ?? true,
      })),
      steps: workflowSteps.map((s) => ({
        id: s.id,
        name: s.name,
        tool: s.tool,
        access: s.access || 'write',
        description: s.description,
        args: s.args,
      })),
    };

    const yaml = stringifyYaml(docObject, { indent: 2 });

    return {
      name: safeName,
      description,
      inputs,
      steps: workflowSteps,
      yaml,
      schemaVersion: '1.0',
    };
  }

  private compileStep(
    step: RecordedStep,
    index: number,
    options: CompilerOptions,
    inputs: WorkflowInputParam[],
    seenParamNames: Set<string>
  ): WorkflowStepDefinition | null {
    const id = `step_${index}`;

    switch (step.type) {
      case 'navigate': {
        let targetUrl = step.url || 'https://example.com';
        if (step.parameterized || options.autoParameterize) {
          const paramName = step.parameterName || 'target_url';
          this.registerParam(inputs, seenParamNames, {
            name: paramName,
            type: 'string',
            description: 'Target URL to open and navigate to',
            defaultValue: targetUrl,
          });
          targetUrl = `{{ inputs.${paramName} }}`;
        }

        return {
          id,
          name: `navigate_to_page`,
          tool: 'browser_navigate',
          access: 'read',
          description: `Navigate browser to ${step.url || 'target URL'}`,
          args: {
            url: targetUrl,
            waitUntil: 'load',
          },
        };
      }

      case 'click': {
        const selector = step.target?.selector || 'body';
        const label = step.target?.text ? `"${step.target.text}"` : selector;

        return {
          id,
          name: `click_${index}`,
          tool: 'browser_click',
          access: 'write',
          description: `Click element ${label}`,
          args: {
            selector,
            timeoutMs: 10000,
          },
        };
      }

      case 'type': {
        const selector = step.target?.selector || 'input';
        let textVal = step.value ?? '';

        if (step.parameterized || (options.autoParameterize && textVal.length > 0)) {
          const candidateName = step.parameterName || this.suggestParamName(step, index);
          this.registerParam(inputs, seenParamNames, {
            name: candidateName,
            type: 'string',
            description: `Value to enter into ${step.target?.placeholder || step.target?.name || selector}`,
            defaultValue: textVal,
          });
          textVal = `{{ inputs.${candidateName} }}`;
        }

        return {
          id,
          name: `type_${index}`,
          tool: 'browser_type',
          access: 'write',
          description: `Type input into ${step.target?.name || selector}`,
          args: {
            selector,
            text: textVal,
            clearFirst: true,
          },
        };
      }

      case 'extract': {
        const selector = step.target?.selector || 'body';
        return {
          id,
          name: `extract_text_${index}`,
          tool: 'browser_extract_text',
          access: 'read',
          description: `Extract text content from ${selector}`,
          args: {
            selector,
            maxLength: 5000,
          },
        };
      }

      case 'wait': {
        const duration = step.durationMs || 1000;
        return {
          id,
          name: `wait_${index}`,
          tool: 'wait',
          access: 'read',
          description: `Wait ${duration}ms`,
          args: {
            durationMs: duration,
          },
        };
      }

      default:
        return null;
    }
  }

  private suggestParamName(step: RecordedStep, index: number): string {
    if (step.target?.name) {
      return step.target.name.toLowerCase().replace(/[^a-z0-9]/g, '_');
    }
    if (step.target?.placeholder) {
      return step.target.placeholder.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 20);
    }
    return `input_value_${index}`;
  }

  private registerParam(
    inputs: WorkflowInputParam[],
    seen: Set<string>,
    param: WorkflowInputParam
  ): void {
    if (!seen.has(param.name)) {
      seen.add(param.name);
      inputs.push(param);
    }
  }
}

/** Singleton shared compiler instance */
let sharedCompiler: WorkflowCompiler | undefined;

export function getSharedWorkflowCompiler(): WorkflowCompiler {
  if (!sharedCompiler) {
    sharedCompiler = new WorkflowCompiler();
  }
  return sharedCompiler;
}
