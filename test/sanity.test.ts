import { describe, it, expect } from 'vitest';
import { node, NodeContext, Workflow } from '@google/adk';

describe('ADK Node and Workflow Sanity', () => {
  it('instantiates node and workflow correctly', () => {
    const testNode = node(
      async (ctx: NodeContext, input: { message: string }) => {
        return { reply: `Echo: ${input.message}` };
      },
      { name: 'EchoNode' }
    );

    const testWorkflow = new Workflow({
      name: 'EchoWorkflow',
      edges: [['START', testNode]],
    });

    expect(testNode.name).toBe('EchoNode');
    expect(testWorkflow.name).toBe('EchoWorkflow');
  });
});
