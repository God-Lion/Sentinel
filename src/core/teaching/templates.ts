/**
 * Built-in Task Templates for Visual Teaching.
 *
 * Pre-engineered, production-ready workflow templates for browser automation,
 * SaaS integration (Gmail, Sheets, Slack), and recurring extraction routines.
 */
import type { TaskTemplate } from './types.js';

export const TASK_TEMPLATES: TaskTemplate[] = [
  {
    id: 'template_daily_email_digest',
    title: 'Daily Email Digest -> Slack',
    description: 'Scans unread emails in Gmail, summarizes important threads, and dispatches a morning briefing to a Slack channel.',
    category: 'saas',
    sampleNlPrompt: 'Every morning at 8:30am, check Gmail for unread emails, summarize them, and post to Slack #general',
    tags: ['gmail', 'slack', 'daily', 'summary'],
    defaultSteps: [
      {
        id: 'step_1',
        type: 'custom',
        timestamp: 0,
        description: 'Search Gmail for unread priority threads',
        value: 'is:unread category:primary',
        parameterized: true,
        parameterName: 'email_search_filter',
        defaultValue: 'is:unread category:primary',
      },
      {
        id: 'step_2',
        type: 'custom',
        timestamp: 0,
        description: 'Synthesize executive summary of message contents',
        value: '{{ ai_summary_generator }}',
      },
      {
        id: 'step_3',
        type: 'custom',
        timestamp: 0,
        description: 'Post notification to Slack channel',
        value: '#general',
        parameterized: true,
        parameterName: 'slack_channel',
        defaultValue: '#general',
      },
    ],
  },
  {
    id: 'template_invoice_sheets_sync',
    title: 'Invoice Extractor -> Google Sheets',
    description: 'Monitors inbox for incoming vendor invoices, extracts total amounts and vendor details, and automatically logs them into a Google Sheet.',
    category: 'automation',
    sampleNlPrompt: 'Every day at 9am, check Gmail for invoices, extract amount and vendor, and append to Expenses spreadsheet',
    tags: ['gmail', 'sheets', 'accounting', 'invoices'],
    defaultSteps: [
      {
        id: 'step_1',
        type: 'custom',
        timestamp: 0,
        description: 'Search Gmail for new invoices and receipts',
        value: 'subject:invoice has:attachment',
        parameterized: true,
        parameterName: 'invoice_search_filter',
        defaultValue: 'subject:invoice has:attachment',
      },
      {
        id: 'step_2',
        type: 'extract',
        timestamp: 0,
        description: 'Extract structured metadata (vendor, invoice date, amount, currency)',
        target: { selector: 'attachment' },
      },
      {
        id: 'step_3',
        type: 'custom',
        timestamp: 0,
        description: 'Append row to Google Sheets Expenses tracker',
        value: 'Expenses',
        parameterized: true,
        parameterName: 'spreadsheet_id',
        defaultValue: 'spreadsheet_expenses_01',
      },
    ],
  },
  {
    id: 'template_web_price_monitor',
    title: 'Web Price & Inventory Monitor',
    description: 'Navigates to an e-commerce or SaaS pricing page with headless Chromium, extracts current pricing and stock status, and alerts on changes.',
    category: 'browser',
    sampleNlPrompt: 'Navigate to https://example.com/pricing every hour and extract the current plan price',
    tags: ['browser', 'playwright', 'scraping', 'pricing'],
    defaultSteps: [
      {
        id: 'step_1',
        type: 'navigate',
        url: 'https://example.com/pricing',
        timestamp: 0,
        description: 'Navigate to pricing page',
        parameterized: true,
        parameterName: 'target_url',
        defaultValue: 'https://example.com/pricing',
      },
      {
        id: 'step_2',
        type: 'extract',
        timestamp: 0,
        target: {
          selector: '.pricing-card .amount, #price',
          text: 'Price Amount',
        },
        description: 'Extract current price value from page element',
      },
      {
        id: 'step_3',
        type: 'custom',
        timestamp: 0,
        description: 'Record telemetry point and trigger alert if price changed',
        value: 'check_price_delta',
      },
    ],
  },
  {
    id: 'template_competitor_news_tracker',
    title: 'Competitor & Tech News Digest',
    description: 'Scrapes target news portals or technology forums, extracts top trending stories, and generates an executive digest.',
    category: 'extraction',
    sampleNlPrompt: 'Go to https://news.ycombinator.com every 2 hours, extract top 5 headlines, and save them to a note',
    tags: ['news', 'scraping', 'hacker-news', 'digest'],
    defaultSteps: [
      {
        id: 'step_1',
        type: 'navigate',
        url: 'https://news.ycombinator.com',
        timestamp: 0,
        description: 'Open news portal',
        parameterized: true,
        parameterName: 'portal_url',
        defaultValue: 'https://news.ycombinator.com',
      },
      {
        id: 'step_2',
        type: 'extract',
        timestamp: 0,
        target: {
          selector: '.athing .titleline > a',
          text: 'Headline links',
        },
        description: 'Extract trending headline titles and links',
      },
      {
        id: 'step_3',
        type: 'custom',
        timestamp: 0,
        description: 'Store extracted digest into Assistant Notes',
        value: 'Competitor News Digest',
      },
    ],
  },
  {
    id: 'template_form_auto_filler',
    title: 'Automated Web Form Submitter',
    description: 'Navigates to an internal web portal or SaaS form, auto-fills credentials and field values, and executes form submission.',
    category: 'browser',
    sampleNlPrompt: 'Go to https://example.com/feedback, enter user feedback, and click submit',
    tags: ['form', 'automation', 'submit', 'playwright'],
    defaultSteps: [
      {
        id: 'step_1',
        type: 'navigate',
        url: 'https://example.com/feedback',
        timestamp: 0,
        description: 'Open feedback portal form',
        parameterized: true,
        parameterName: 'form_url',
        defaultValue: 'https://example.com/feedback',
      },
      {
        id: 'step_2',
        type: 'type',
        timestamp: 0,
        target: {
          selector: 'textarea#message, input[name="feedback"]',
          name: 'feedback',
          placeholder: 'Enter feedback here',
        },
        value: 'System status report: All services operational.',
        parameterized: true,
        parameterName: 'feedback_message',
        defaultValue: 'System status report: All services operational.',
        description: 'Enter message into feedback field',
      },
      {
        id: 'step_3',
        type: 'click',
        timestamp: 0,
        target: {
          selector: 'button[type="submit"], button#submit-btn',
          text: 'Submit Feedback',
        },
        description: 'Click Submit button',
      },
    ],
  },
];

export function getTaskTemplates(): TaskTemplate[] {
  return [...TASK_TEMPLATES];
}

export function getTaskTemplateById(id: string): TaskTemplate | undefined {
  return TASK_TEMPLATES.find((t) => t.id === id);
}
