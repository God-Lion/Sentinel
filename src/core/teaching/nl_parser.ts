/**
 * Natural Language to Workflow Parser.
 *
 * Deconstructs natural language task instructions into structured actions,
 * automated schedules (cron expressions), and parameter schemas.
 */
import type {
  NlParseResult,
  RecordedStep,
} from './types.js';

export class NlWorkflowParser {
  /**
   * Parses natural language instructions into a structured workflow specification.
   */
  parse(instruction: string): NlParseResult {
    const text = instruction.trim();
    if (!text) {
      return {
        title: 'Empty Task',
        description: '',
        steps: [],
        confidence: 0,
        detectedTools: [],
        error: 'Instruction cannot be empty',
      };
    }

    const schedule = this.extractSchedule(text);
    const toolsDetected = new Set<string>();
    const steps: RecordedStep[] = [];

    let stepCounter = 1;

    // 1. URL Navigation Detection
    const urlMatch = text.match(/https?:\/\/[^\s"',)]+/i);
    if (urlMatch) {
      const url = urlMatch[0];
      toolsDetected.add('browser_navigate');
      steps.push({
        id: `step_${stepCounter++}`,
        type: 'navigate',
        url,
        timestamp: Date.now(),
        description: `Navigate to ${url}`,
        parameterized: true,
        parameterName: 'target_url',
      });
    }

    // 2. Email / Gmail Detection
    if (/\b(gmail|email|inbox|messages|mail)\b/i.test(text)) {
      toolsDetected.add('composio_gmail');
      const isSearch = /\b(check|find|search|look for|filter)\b/i.test(text);
      const isSend = /\b(send|reply|forward|dispatch)\b/i.test(text);

      if (isSearch) {
        let query = 'is:unread';
        const invoiceMatch = text.match(/\b(?:for|about)\s+([a-z0-9_-]+)/i);
        if (invoiceMatch) {
          query = invoiceMatch[1];
        } else if (/invoice/i.test(text)) {
          query = 'subject:invoice';
        }

        steps.push({
          id: `step_${stepCounter++}`,
          type: 'custom',
          timestamp: Date.now(),
          description: `Search Gmail for "${query}"`,
          value: query,
          parameterized: true,
          parameterName: 'search_query',
        });
      }

      if (isSend) {
        steps.push({
          id: `step_${stepCounter++}`,
          type: 'custom',
          timestamp: Date.now(),
          description: 'Send email with summary report',
          value: '{{ report_content }}',
        });
      }
    }

    // 3. Extraction / Scraping Detection
    if (/\b(extract|scrape|parse|get|pull|read|collect)\b/i.test(text)) {
      toolsDetected.add('browser_extract_text');
      const targetMatch = text.match(/\b(?:extract|scrape|get|pull)\s+([a-z0-9\s_-]+?)(?:\s+from|\s+and|\s+into|$)/i);
      const targetName = targetMatch ? targetMatch[1].trim() : 'content';

      steps.push({
        id: `step_${stepCounter++}`,
        type: 'extract',
        target: {
          selector: targetName === 'content' ? 'body' : `.${targetName.replace(/\s+/g, '-')}`,
          text: targetName,
        },
        timestamp: Date.now(),
        description: `Extract ${targetName} from page`,
      });
    }

    // 4. Form Typing Detection
    const typeMatches = Array.from(text.matchAll(/(?:(?:type|enter|input|fill)\s+|,\s*|\band\s+)["']?([^"',\s]+)["']?\s+(?:in|into)\s+["']?([^"',\s]+)["']?/gi));
    for (const match of typeMatches) {
      toolsDetected.add('browser_type');
      const val = match[1].trim();
      const field = match[2].trim();
      steps.push({
        id: `step_${stepCounter++}`,
        type: 'type',
        target: {
          selector: `input[name="${field}"], #${field}, [placeholder*="${field}"]`,
          name: field,
        },
        value: val,
        timestamp: Date.now(),
        description: `Enter "${val}" into ${field}`,
      });
    }

    // 5. Button Click Detection
    const clickMatches = Array.from(text.matchAll(/(?:click|press|submit|tap)\s+(?:on\s+)?["']?([^"'\s,]+(?:\s+button|\s+link)?)["']?/gi));
    for (const match of clickMatches) {
      toolsDetected.add('browser_click');
      const btn = match[1].trim();
      steps.push({
        id: `step_${stepCounter++}`,
        type: 'click',
        target: {
          selector: `button:has-text("${btn}"), #${btn}`,
          text: btn,
        },
        timestamp: Date.now(),
        description: `Click "${btn}"`,
      });
    }

    // 6. Google Sheets Detection
    if (/\b(sheets?|spreadsheet|excel|rows?)\b/i.test(text)) {
      toolsDetected.add('sheets_append_row');
      const sheetNameMatch = text.match(/\b(?:to|into)\s+(?:the\s+)?([a-z0-9_-]+)\s+(?:sheet|spreadsheet)\b/i);
      const sheetTitle = sheetNameMatch ? sheetNameMatch[1] : 'Sheet1';

      steps.push({
        id: `step_${stepCounter++}`,
        type: 'custom',
        timestamp: Date.now(),
        description: `Append row to Google Sheet "${sheetTitle}"`,
        value: sheetTitle,
      });
    }

    // 7. Slack Detection
    if (/\b(slack|channel|chat)\b/i.test(text)) {
      toolsDetected.add('composio_slack');
      const channelMatch = text.match(/#([a-z0-9_-]+)/i);
      const channel = channelMatch ? `#${channelMatch[1]}` : '#general';

      steps.push({
        id: `step_${stepCounter++}`,
        type: 'custom',
        timestamp: Date.now(),
        description: `Post notification to Slack channel ${channel}`,
        value: channel,
      });
    }

    // Fallback if no steps were recognized
    if (steps.length === 0) {
      steps.push({
        id: 'step_1',
        type: 'custom',
        timestamp: Date.now(),
        description: `Execute instruction: ${text.slice(0, 80)}`,
        value: text,
      });
    }

    // Title generation
    const title = this.generateTitle(text);

    return {
      title,
      description: text,
      schedule,
      steps,
      confidence: toolsDetected.size > 0 ? 0.9 : 0.6,
      detectedTools: Array.from(toolsDetected),
    };
  }

  private extractSchedule(text: string): { cron: string; human: string } | undefined {
    const lower = text.toLowerCase();

    // "every day at 9am" or "daily at 9:00"
    const dailyMatch = lower.match(/(?:every day|daily|every morning)\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
    if (dailyMatch) {
      let hour = parseInt(dailyMatch[1], 10);
      const minute = dailyMatch[2] ? parseInt(dailyMatch[2], 10) : 0;
      const meridiem = dailyMatch[3];
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;
      return {
        cron: `${minute} ${hour} * * *`,
        human: `Daily at ${dailyMatch[1]}:${minute.toString().padStart(2, '0')} ${meridiem ? meridiem.toUpperCase() : ''}`.trim(),
      };
    }

    // "every hour" / "hourly"
    if (/\b(every hour|hourly)\b/.test(lower)) {
      return {
        cron: '0 * * * *',
        human: 'Every hour on the hour',
      };
    }

    // "every N minutes"
    const minMatch = lower.match(/every\s+(\d+)\s+minutes?/);
    if (minMatch) {
      const mins = parseInt(minMatch[1], 10);
      return {
        cron: `*/${mins} * * * *`,
        human: `Every ${mins} minutes`,
      };
    }

    // "every monday at 9am"
    const dayMatch = lower.match(/every\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
    if (dayMatch) {
      const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      const dow = days.indexOf(dayMatch[1]);
      let hour = parseInt(dayMatch[2], 10);
      const minute = dayMatch[3] ? parseInt(dayMatch[3], 10) : 0;
      const meridiem = dayMatch[4];
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;
      return {
        cron: `${minute} ${hour} * * ${dow}`,
        human: `Every ${dayMatch[1]} at ${dayMatch[2]}:${minute.toString().padStart(2, '0')} ${meridiem ? meridiem.toUpperCase() : ''}`.trim(),
      };
    }

    return undefined;
  }

  private generateTitle(text: string): string {
    const clean = text.replace(/^(every [^,]+,\s*|please\s+|help me\s+)/i, '');
    const firstClause = clean.split(/[.,;\n]/)[0].trim();
    if (firstClause.length <= 40) {
      return firstClause.charAt(0).toUpperCase() + firstClause.slice(1);
    }
    return firstClause.slice(0, 37) + '...';
  }
}

/** Singleton shared parser */
let sharedParser: NlWorkflowParser | undefined;

export function getSharedNlWorkflowParser(): NlWorkflowParser {
  if (!sharedParser) {
    sharedParser = new NlWorkflowParser();
  }
  return sharedParser;
}
