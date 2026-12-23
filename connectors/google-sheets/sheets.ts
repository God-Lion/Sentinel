/**
 * Dedicated Google Sheets connector and helper tools.
 *
 * Provides structured read, write, and append operations for spreadsheets.
 */
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { ComposioClient, type ComposioClientOptions } from '../composio/client.js';

export interface SheetCellMatrix {
  values: unknown[][];
  range: string;
}

export interface AppendRowsOptions {
  valueInputOption?: 'RAW' | 'USER_ENTERED';
  insertDataOption?: 'INSERT_ROWS' | 'OVERWRITE';
}

export interface AppendRowsResult {
  success: boolean;
  appendedRows: number;
  updatedRange?: string;
}

/**
 * Formats an A1-notation range, quoting sheet names containing spaces or special characters.
 */
export function formatSheetRange(sheetName: string, cellRange?: string): string {
  const trimmed = sheetName.trim();
  if (!trimmed) {
    throw new Error('Sheet name must not be empty');
  }
  const alreadyQuoted = trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2;
  const formatted = alreadyQuoted
    ? trimmed
    : /[^A-Za-z0-9_]/.test(trimmed)
    ? `'${trimmed.replace(/'/g, "''")}'`
    : trimmed;
  return cellRange ? `${formatted}!${cellRange}` : formatted;
}

export class GoogleSheetsHelper {
  private readonly composio: ComposioClient;

  constructor(composio?: ComposioClient | ComposioClientOptions) {
    if (composio instanceof ComposioClient) {
      this.composio = composio;
    } else {
      this.composio = new ComposioClient(composio);
    }
  }

  /**
   * Reads a matrix of values from a spreadsheet range in A1 notation (e.g. "Sheet1!A1:D10").
   */
  async readRange(spreadsheetId: string, range: string): Promise<unknown[][]> {
    const result = await this.composio.executeAction('GOOGLE_SHEETS_GET_SPREADSHEET_VALUES', {
      spreadsheetId,
      range,
    });

    if (!result.success) {
      throw new Error(`Failed to read sheet range ${range}: ${result.error}`);
    }

    const data = result.data as any;
    return (data?.values || data?.result?.values || []) as unknown[][];
  }

  /**
   * Updates a cell range with a 2D matrix of values.
   */
  async updateRange(spreadsheetId: string, range: string, values: unknown[][]): Promise<{ success: boolean }> {
    const result = await this.composio.executeAction('GOOGLE_SHEETS_BATCH_UPDATE', {
      spreadsheetId,
      range,
      values,
    });

    if (!result.success) {
      throw new Error(`Failed to update sheet range ${range}: ${result.error}`);
    }

    return { success: true };
  }

  /**
   * Appends one or more rows to the end of a sheet table using true append semantics
   * (`GOOGLE_SHEETS_APPEND_VALUES` with `INSERT_ROWS`), never overwriting row 1.
   */
  async appendRows(
    spreadsheetId: string,
    sheetName: string,
    rows: unknown[][],
    options: AppendRowsOptions = {}
  ): Promise<AppendRowsResult> {
    const id = spreadsheetId.trim();
    if (!id) {
      throw new Error('Spreadsheet ID must not be empty');
    }
    const range = formatSheetRange(sheetName, 'A1');
    if (rows.length === 0) {
      return { success: true, appendedRows: 0 };
    }

    const result = await this.composio.executeAction('GOOGLE_SHEETS_APPEND_VALUES', {
      spreadsheetId: id,
      range,
      values: rows,
      valueInputOption: options.valueInputOption ?? 'USER_ENTERED',
      insertDataOption: options.insertDataOption ?? 'INSERT_ROWS',
    });

    if (!result.success) {
      throw new Error(`Failed to append rows to sheet ${range}: ${result.error}`);
    }

    const data = result.data as any;
    const updatedRange = (data?.updates?.updatedRange ?? data?.updatedRange) as string | undefined;
    return {
      success: true,
      appendedRows: rows.length,
      ...(updatedRange ? { updatedRange } : {}),
    };
  }

  /**
   * Appends a single row to a sheet using true append semantics.
   */
  async appendRow(
    spreadsheetId: string,
    sheetName: string,
    row: unknown[],
    options?: AppendRowsOptions
  ): Promise<AppendRowsResult> {
    return this.appendRows(spreadsheetId, sheetName, [row], options);
  }
}

/** ADK Tool: Read spreadsheet cell values */
export const sheetsReadRangeTool = new FunctionTool({
  name: 'sheets_read_range',
  description: '[READ] Reads a 2D matrix of values from a Google Sheets spreadsheet using A1 notation.',
  parameters: z.object({
    spreadsheetId: z.string().describe('The Google Sheet spreadsheet ID'),
    range: z.string().describe('Range in A1 notation (e.g. "Sheet1!A1:E20")'),
  }),
  execute: async ({ spreadsheetId, range }: { spreadsheetId: string; range: string }) => {
    const helper = new GoogleSheetsHelper();
    try {
      const values = await helper.readRange(spreadsheetId, range);
      return { success: true, values, rowCount: values.length };
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) };
    }
  },
});

/** ADK Tool: Append row to spreadsheet */
export const sheetsAppendRowTool = new FunctionTool({
  name: 'sheets_append_row',
  description: '[WRITE] Appends a row of values to the specified sheet in a Google Sheet spreadsheet.',
  parameters: z.object({
    spreadsheetId: z.string().describe('The Google Sheet spreadsheet ID'),
    sheetName: z.string().describe('The sheet or tab name (e.g. "Expenses" or "Sheet1")'),
    row: z.array(z.unknown()).describe('Array of cell values for the new row'),
  }),
  execute: async ({ spreadsheetId, sheetName, row }: { spreadsheetId: string; sheetName: string; row: unknown[] }) => {
    const helper = new GoogleSheetsHelper();
    try {
      const res = await helper.appendRow(spreadsheetId, sheetName, row);
      return res;
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) };
    }
  },
});
