/**
 * How much of a model's context the same data takes as JSON, as TOON and (where the source is a table anyway) as CSV.
 *
 * Offline and deterministic: no model, no network. Sizes are characters, with a rough token count at four characters a token
 * (a stand-in: the real count depends on the model's tokenizer, which only a live run measures). The list-heavy chat snapshot is
 * measured in `test/system_snapshot.test.ts`, which needs a board; this covers the data a tool or a brief hands an agent.
 *
 * The CSV column is there on purpose: a table that already is CSV gains nothing from TOON. The gain is over JSON.
 */
import { encode, savedRatio, TOON_NOTE, type ToonValue } from '../utils/toon.js';

export interface SizeRow {
  name: string;
  /** What the data looks like to a model today. */
  jsonChars: number;
  toonChars: number;
  /** Only for data that is naturally a table. */
  csvChars?: number;
  /** TOON's saving over JSON, 0.5 = half. Negative when TOON is longer. */
  savedVsJson: number;
  approxTokensJson: number;
  approxTokensToon: number;
}

const VENDORS = ['Acme Supplies', 'Globex Corp', 'Initech', 'Umbrella Ltd', 'Hooli', 'Stark Industries', 'Wayne Enterprises, Inc.', 'Soylent'];
const TAX = ['VAT20', 'VAT5', 'EXEMPT', 'ZERO'];

/** `count` bank-feed lines, the way a bank API returns them. */
export function syntheticBankFeed(count: number): Array<Record<string, string | number>> {
  return Array.from({ length: count }, (_, i) => ({
    id: `TXN-${100000 + i * 7}`,
    date: `2026-09-${String((i % 28) + 1).padStart(2, '0')}`,
    amount: Number((((i * 37) % 900) + 12.5 + (i % 3) * 0.25).toFixed(2)),
    vendor: VENDORS[i % VENDORS.length],
    tax_code: TAX[i % TAX.length],
    reference: `INV-${2026000 + i}`,
  }));
}

/** A workspace folder listing as `list_workspace_directory` returns it. */
export function syntheticDirectory(count: number): Array<{ name: string; isDirectory: boolean }> {
  return Array.from({ length: count }, (_, i) => (i % 6 === 0 ? { name: `module-${i}`, isDirectory: true } : { name: `source_file_${i}.ts`, isDirectory: false }));
}

const csv = (rows: Array<Record<string, string | number>>): string => {
  const cell = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const fields = Object.keys(rows[0] ?? {});
  return [fields.join(','), ...rows.map((r) => fields.map((f) => cell(r[f])).join(','))].join('\n');
};

function measure(name: string, value: ToonValue, csvText?: string): SizeRow {
  const json = JSON.stringify(value);
  // What a model is actually given: the format note counts against TOON
  const toon = `${TOON_NOTE}\n${encode(value)}`;
  return {
    name,
    jsonChars: json.length,
    toonChars: toon.length,
    ...(csvText === undefined ? {} : { csvChars: csvText.length }),
    savedVsJson: savedRatio(json, toon),
    approxTokensJson: Math.ceil(json.length / 4),
    approxTokensToon: Math.ceil(toon.length / 4),
  };
}

export function runContextSizeSuite(): SizeRow[] {
  const rows: SizeRow[] = [];
  for (const n of [5, 25, 100, 500]) {
    const feed = syntheticBankFeed(n);
    rows.push(measure(`bank feed, ${n} transactions (read_workspace_file format "toon")`, feed, csv(feed)));
  }
  for (const n of [10, 60, 200]) rows.push(measure(`directory listing, ${n} entries (list_workspace_directory)`, syntheticDirectory(n)));
  rows.push(measure('delegation input, 40 records (renderTaskBrief)', { period: '2026-09', currency: 'EUR', transactions: syntheticBankFeed(40) }));
  return rows;
}
