import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/ui/components/Markdown.js';
import { stripMarkdown } from '../src/ui/utils/markdown.js';
import { resolveExecutionPlan } from './support/apps.js';

/** A trimmed copy of the analyst answer that showed up as raw markdown in the task popup. */
const ANSWER = `### 1. Dedicated MCP Tools in \`src/tools/mcp/\`
From \`src/tools/mcp/universal_adapter.ts\`:
* **\`call_filesystem_mcp\`**: Invokes tools from the filesystem MCP server.
* **\`list_filesystem_mcp_tools\`**: Returns all available tools.

---

### 2. Configured MCP Servers

| Server ID | Transport | Status |
| :--- | :--- | :--- |
| **\`mnemory\`** | \`streamable-http\` | Enabled |
| **\`mysql\`** | \`stdio\` | **Disabled** |
`;

const html = (md: string) => renderToStaticMarkup(React.createElement(Markdown, null, md));

describe('markdown rendering', () => {
  it('turns an analyst answer into real headings, lists, code and a table', () => {
    const out = html(ANSWER);
    expect(out).toContain('<h3>');
    expect(out).toContain('<ul>');
    expect(out).toContain('<strong><code>call_filesystem_mcp</code></strong>');
    expect(out).toContain('<table>');
    expect(out).toContain('<th');
    expect(out).toContain('<hr');
    // Nothing of the markdown syntax is left showing
    expect(out).not.toContain('###');
    expect(out).not.toContain('**');
    expect(out).not.toContain('| :---');
  });

  it('does not render raw HTML or script links from model output', () => {
    const raw = html('<script>alert(1)</script> <img src=x onerror=alert(1)>');
    // Shown as inert text, never as elements
    expect(raw).not.toContain('<script');
    expect(raw).not.toContain('<img');

    const link = html('[click](javascript:alert(1))');
    expect(link).not.toContain('href="javascript');
  });

  it('opens links in a new tab without leaking the opener', () => {
    const out = html('[docs](https://example.com)');
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
  });
});

describe('plain-text previews', () => {
  it('flattens the analyst answer to readable text', () => {
    const out = stripMarkdown(ANSWER);
    expect(out).toBe(
      '1. Dedicated MCP Tools in src/tools/mcp/ From src/tools/mcp/universal_adapter.ts: ' +
        'call_filesystem_mcp: Invokes tools from the filesystem MCP server. ' +
        'list_filesystem_mcp_tools: Returns all available tools. ' +
        '2. Configured MCP Servers Server ID Transport Status mnemory streamable-http Enabled mysql stdio Disabled'
    );
  });

  it('keeps snake_case identifiers and lone asterisks intact', () => {
    expect(stripMarkdown('use call_filesystem_mcp and mnemory_store_artifact')).toBe('use call_filesystem_mcp and mnemory_store_artifact');
    expect(stripMarkdown('2 * 3 * 4')).toBe('2 * 3 * 4');
    expect(stripMarkdown('_emphasis_ and *also* and __strong__')).toBe('emphasis and also and strong');
  });

  it('drops code fences, quotes, links and images but keeps their text', () => {
    expect(stripMarkdown('```ts\nconst a = 1;\n```\n> quoted [link](http://x.y) ![alt](i.png)')).toBe('const a = 1; quoted link alt');
  });

  it('handles empty input', () => {
    expect(stripMarkdown('')).toBe('');
  });
});

describe('question detection for plain questions', () => {
  const plan = (title: string) =>
    resolveExecutionPlan({ initiativeId: 'q', title, description: title, requestedBy: 'u', isHighImpact: false, targetDirectory: 'src' } as any);

  it.each([
    'in what workspace curently we working',
    'Do we have any tests for the router',
    'Is the server running the latest code?',
    'are there unused exports in src/ui',
    'the log file is empty, why?',
    'whats the default retention',
  ])('answers "%s" read-only', (q) => {
    expect(plan(q).archetype).toBe('READ_ONLY_INQUIRY');
  });

  it.each(['Should we add caching?', 'Can you fix the login page?', 'Do we need to update the docs?'])('still builds for "%s"', (q) => {
    expect(plan(q).archetype).not.toBe('READ_ONLY_INQUIRY');
  });
});
