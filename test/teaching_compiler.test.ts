import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import { parse as parseYaml } from 'yaml';
import {
  buildResilientSelector,
  coalesceTypingEvents,
  cleanRecordedSteps,
  TeachingRecorder,
  WorkflowCompiler,
  NlWorkflowParser,
  getTaskTemplates,
  getTaskTemplateById,
  type RecordedStep,
} from '../src/core/teaching/index.js';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';

describe('Phase 3: Visual Teaching & Macro Compiler', () => {
  describe('Step Detector & Action Coalescer', () => {
    it('builds resilient element selectors by priority', () => {
      // 1. Stable ID
      const byId = buildResilientSelector({ tag: 'button', id: 'submit-login' });
      expect(byId.selector).toBe('#submit-login');
      expect(byId.strategy).toBe('id');

      // 2. data-testid
      const byTestId = buildResilientSelector({ selector: '[data-testid="user-avatar"]' });
      expect(byTestId.strategy).toBe('data-testid');

      // 3. Name attribute
      const byName = buildResilientSelector({ tag: 'input', name: 'emailAddress' });
      expect(byName.selector).toBe('input[name="emailAddress"]');
      expect(byName.strategy).toBe('name');

      // 4. Aria label
      const byAria = buildResilientSelector({ tag: 'button', ariaLabel: 'Close Dialog' });
      expect(byAria.selector).toBe('[aria-label="Close Dialog"]');

      // 5. Placeholder
      const byPlaceholder = buildResilientSelector({ tag: 'input', placeholder: 'Search products...' });
      expect(byPlaceholder.selector).toBe('input[placeholder="Search products..."]');

      // 6. Text content on buttons
      const byText = buildResilientSelector({ tag: 'button', text: 'Confirm Order' });
      expect(byText.selector).toContain('Confirm Order');
      expect(byText.strategy).toBe('text');
    });

    it('coalesces granular typing events into a single step', () => {
      const rawSteps: RecordedStep[] = [
        {
          id: 'step_1',
          type: 'type',
          target: { selector: '#search-input' },
          value: 'a',
          timestamp: 1000,
        },
        {
          id: 'step_2',
          type: 'type',
          target: { selector: '#search-input' },
          value: 'ag',
          timestamp: 1100,
        },
        {
          id: 'step_3',
          type: 'type',
          target: { selector: '#search-input' },
          value: 'agent',
          timestamp: 1200,
        },
        {
          id: 'step_4',
          type: 'click',
          target: { selector: '#submit-btn' },
          timestamp: 1300,
        },
      ];

      const coalesced = coalesceTypingEvents(rawSteps);
      expect(coalesced.length).toBe(2);
      expect(coalesced[0].type).toBe('type');
      expect(coalesced[0].value).toBe('agent');
      expect(coalesced[1].type).toBe('click');
    });

    it('cleans steps by removing redundant navigations and tiny scroll noise', () => {
      const noisySteps: RecordedStep[] = [
        {
          id: 's1',
          type: 'navigate',
          url: 'https://example.com/app',
          timestamp: 100,
        },
        {
          id: 's2',
          type: 'navigate',
          url: 'https://example.com/app', // duplicate
          timestamp: 110,
        },
        {
          id: 's3',
          type: 'scroll',
          value: '12', // tiny scroll jitter (< 50px)
          timestamp: 120,
        },
        {
          id: 's4',
          type: 'click',
          target: { selector: '#next-btn', text: 'Next' },
          timestamp: 130,
        },
      ];

      const cleaned = cleanRecordedSteps(noisySteps);
      expect(cleaned.length).toBe(2);
      expect(cleaned[0].type).toBe('navigate');
      expect(cleaned[1].type).toBe('click');
      expect(cleaned[1].description).toContain('Next');
    });
  });

  describe('Workflow Compiler', () => {
    it('compiles recorded steps into valid YAML and parameterized workflow', () => {
      const compiler = new WorkflowCompiler();

      const steps: RecordedStep[] = [
        {
          id: 's1',
          type: 'navigate',
          url: 'https://app.example.com/dashboard',
          timestamp: 1000,
          parameterized: true,
          parameterName: 'dashboard_url',
        },
        {
          id: 's2',
          type: 'type',
          target: { selector: 'input#query', name: 'search_term' },
          value: 'Quarterly Financials',
          timestamp: 2000,
          parameterized: true,
          parameterName: 'search_keyword',
        },
        {
          id: 's3',
          type: 'click',
          target: { selector: 'button#search-btn', text: 'Search' },
          timestamp: 3000,
        },
        {
          id: 's4',
          type: 'extract',
          target: { selector: '.results-table' },
          timestamp: 4000,
        },
      ];

      const compiled = compiler.compile('Financial Report Scraper', 'Extracts quarterly results', steps);

      expect(compiled.name).toBe('financial_report_scraper');
      expect(compiled.inputs.length).toBe(2);
      expect(compiled.inputs[0].name).toBe('dashboard_url');
      expect(compiled.inputs[1].name).toBe('search_keyword');

      expect(compiled.steps.length).toBe(4);
      expect(compiled.steps[0].tool).toBe('browser_navigate');
      expect(compiled.steps[0].args.url).toBe('{{ inputs.dashboard_url }}');

      expect(compiled.steps[1].tool).toBe('browser_type');
      expect(compiled.steps[1].args.text).toBe('{{ inputs.search_keyword }}');

      expect(compiled.steps[2].tool).toBe('browser_click');
      expect(compiled.steps[3].tool).toBe('browser_extract_text');

      // Verify valid YAML
      const parsedYaml = parseYaml(compiled.yaml);
      expect(parsedYaml.name).toBe('financial_report_scraper');
      expect(parsedYaml.version).toBe(1);
      expect(Array.isArray(parsedYaml.steps)).toBe(true);
      expect(parsedYaml.steps.length).toBe(4);
    });

    it('auto-parameterizes values when option is enabled', () => {
      const compiler = new WorkflowCompiler();

      const steps: RecordedStep[] = [
        {
          id: 's1',
          type: 'navigate',
          url: 'https://store.example.com',
          timestamp: 1000,
        },
        {
          id: 's2',
          type: 'type',
          target: { selector: 'input[name="user_email"]', name: 'user_email' },
          value: 'test@example.com',
          timestamp: 2000,
        },
      ];

      const compiled = compiler.compile('Auto Param Test', 'Testing auto param', steps, {
        autoParameterize: true,
      });

      expect(compiled.inputs.length).toBe(2);
      expect(compiled.inputs.some((i) => i.name === 'target_url')).toBe(true);
      expect(compiled.inputs.some((i) => i.name === 'user_email')).toBe(true);
    });
  });

  describe('Natural Language Workflow Parser', () => {
    it('parses daily recurring schedule and multi-tool workflow', () => {
      const parser = new NlWorkflowParser();
      const prompt = 'Every morning at 9am, check my Gmail for invoices, extract amounts, and add them to the Expenses spreadsheet';

      const res = parser.parse(prompt);
      expect(res.error).toBeUndefined();
      expect(res.schedule).toBeDefined();
      expect(res.schedule?.cron).toBe('0 9 * * *');
      expect(res.schedule?.human).toContain('9:00');

      expect(res.detectedTools).toContain('composio_gmail');
      expect(res.detectedTools).toContain('browser_extract_text');
      expect(res.detectedTools).toContain('sheets_append_row');
      expect(res.steps.length).toBeGreaterThanOrEqual(3);
    });

    it('parses hourly schedule and web extraction prompt', () => {
      const parser = new NlWorkflowParser();
      const prompt = 'Every hour, go to https://news.ycombinator.com and extract headlines';

      const res = parser.parse(prompt);
      expect(res.schedule?.cron).toBe('0 * * * *');
      expect(res.steps.some((s) => s.type === 'navigate' && s.url?.includes('news.ycombinator.com'))).toBe(true);
      expect(res.steps.some((s) => s.type === 'extract')).toBe(true);
    });

    it('parses form filling and button click actions', () => {
      const parser = new NlWorkflowParser();
      const prompt = 'Go to https://example.com/login, enter alice in username, secret in password, and click submit button';

      const res = parser.parse(prompt);
      expect(res.steps.some((s) => s.type === 'navigate')).toBe(true);
      expect(res.steps.some((s) => s.type === 'type' && s.value === 'alice')).toBe(true);
      expect(res.steps.some((s) => s.type === 'type' && s.value === 'secret')).toBe(true);
      expect(res.steps.some((s) => s.type === 'click')).toBe(true);
    });

    it('handles empty input gracefully', () => {
      const parser = new NlWorkflowParser();
      const res = parser.parse('   ');
      expect(res.error).toBeDefined();
      expect(res.confidence).toBe(0);
    });
  });

  describe('Task Templates', () => {
    it('lists built-in task templates across diverse categories', () => {
      const templates = getTaskTemplates();
      expect(templates.length).toBeGreaterThanOrEqual(4);

      const categories = new Set(templates.map((t) => t.category));
      expect(categories.has('saas')).toBe(true);
      expect(categories.has('automation')).toBe(true);
      expect(categories.has('browser')).toBe(true);
      expect(categories.has('extraction')).toBe(true);
    });

    it('retrieves template by unique identifier', () => {
      const t = getTaskTemplateById('template_daily_email_digest');
      expect(t).toBeDefined();
      expect(t?.title).toContain('Daily Email Digest');
      expect(t?.defaultSteps.length).toBeGreaterThan(0);
    });
  });

  describe('Teaching Recorder Session Management', () => {
    it('manages recording lifecycle (start, record, pause, resume, stop)', () => {
      const recorder = new TeachingRecorder();

      // Start session
      const session = recorder.startSession('Checkout Flow', 'https://shop.local');
      expect(session.status).toBe('recording');
      expect(session.steps.length).toBe(1);
      expect(session.steps[0].type).toBe('navigate');

      // Record step
      const step2 = recorder.recordStep(session.id, {
        type: 'click',
        target: { id: 'buy-now-btn', text: 'Buy Now' },
      });
      expect(step2.id).toBe('step_2');
      expect(step2.target?.selector).toBe('#buy-now-btn');

      // Pause
      recorder.pauseSession(session.id);
      expect(recorder.getSession(session.id)?.status).toBe('paused');

      // Resume
      recorder.resumeSession(session.id);
      expect(recorder.getSession(session.id)?.status).toBe('recording');

      // Record another
      recorder.recordStep(session.id, {
        type: 'type',
        target: { name: 'promoCode' },
        value: 'DISCOUNT20',
      });

      // Stop
      const finalized = recorder.stopSession(session.id);
      expect(finalized.status).toBe('stopped');
      expect(finalized.steps.length).toBe(3);
    });
  });

  describe('Server API Endpoints (/api/teaching)', () => {
    let server: http.Server;
    let baseUrl: string;

    beforeAll(async () => {
      const initiativeService = new InitiativeService({
        run: async () => {},
      });

      server = createServer(initiativeService);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      const addr = server.address() as any;
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('GET /api/teaching/templates returns catalog of templates', async () => {
      const res = await fetch(`${baseUrl}/api/teaching/templates`, {
        headers: { 'x-pipeline-client': 'ui' },
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(Array.isArray(data.templates)).toBe(true);
      expect(data.templates.length).toBeGreaterThanOrEqual(4);
    });

    it('POST /api/teaching/parse-nl parses natural language into workflow', async () => {
      const res = await fetch(`${baseUrl}/api/teaching/parse-nl`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          instruction: 'Every day at 8am, check Gmail and send summary to Slack #daily',
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.schedule?.cron).toBe('0 8 * * *');
      expect(data.detectedTools).toContain('composio_gmail');
      expect(data.detectedTools).toContain('composio_slack');
    });

    it('POST /api/teaching/compile emits valid YAML pipeline', async () => {
      const res = await fetch(`${baseUrl}/api/teaching/compile`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          name: 'Web Price Watcher',
          description: 'Tracks product price',
          steps: [
            { type: 'navigate', url: 'https://example.com/item' },
            { type: 'extract', target: { selector: '.price' } },
          ],
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.name).toBe('web_price_watcher');
      expect(data.yaml).toContain('browser_navigate');
      expect(data.yaml).toContain('browser_extract_text');
    });

    it('manages recording session via REST endpoints', async () => {
      // 1. Start
      const startRes = await fetch(`${baseUrl}/api/teaching/record/start`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          name: 'Portal Test Flow',
          url: 'https://portal.local',
        }),
      });

      expect(startRes.status).toBe(201);
      const session = (await startRes.json()) as any;
      expect(session.id).toBeDefined();

      // 2. Add Step
      const stepRes = await fetch(`${baseUrl}/api/teaching/record/${session.id}/step`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          step: {
            type: 'click',
            target: { id: 'login-btn', text: 'Log In' },
          },
        }),
      });

      expect(stepRes.status).toBe(201);
      const step = (await stepRes.json()) as any;
      expect(step.target.selector).toBe('#login-btn');

      // 3. Get Session
      const getRes = await fetch(`${baseUrl}/api/teaching/record/${session.id}`, {
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(getRes.status).toBe(200);
      const fetched = (await getRes.json()) as any;
      expect(fetched.steps.length).toBe(2);

      // 4. Stop Session
      const stopRes = await fetch(`${baseUrl}/api/teaching/record/stop`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({ sessionId: session.id }),
      });
      expect(stopRes.status).toBe(200);
      const stopped = (await stopRes.json()) as any;
      expect(stopped.status).toBe('stopped');
    });
  });
});
