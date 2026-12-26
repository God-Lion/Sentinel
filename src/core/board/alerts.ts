/**
 * Telling a person that unattended work needs them.
 *
 * Autopilot runs with nobody watching, so every way it can stall must reach someone who is not looking at the board: a run
 * waiting at the approval gate, the day's budget used up, the provider failing, Autopilot switching itself off. Each is an
 * alert with a `key` (what it is about), and an alert whose key was already raised is not sent again until its repeat interval
 * has passed, so a condition that is checked every few seconds says it once, then reminds.
 *
 * Alerts always go to the log and to `recent()` (the board shows them). When `PIPELINE_ALERT_WEBHOOK` names an http(s) URL they
 * are also POSTed there as JSON, with `text` and `content` set to the same one-line message so a Slack or Discord incoming
 * webhook accepts them as they are. Only ids, titles and reasons are sent, never a run's write-up. A webhook that cannot be
 * reached is logged and tried again a minute later; it never affects the work.
 */
import type Database from 'better-sqlite3';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { getDbDir, openDatabase } from '../utils/sqlite_file.js';

export type AlertSeverity = 'info' | 'warning' | 'critical';

/** What an alert is about. */
export type AlertKind =
  | 'approval_waiting'
  | 'approval_expired'
  | 'run_deadline'
  | 'approvals_blocking'
  | 'budget_exhausted'
  | 'provider_trouble'
  | 'env_blocked'
  | 'autopilot_stopped'
  | 'workspace_quarantined'
  | 'routine_suspended'
  | 'goal_review'
  | 'goal_blocked'
  | 'goal_complete'
  | 'delegation_done'
  | 'delegation_needs_input'
  | 'delegation_failed'
  | 'serafort_posture_degraded'
  | 'arelis_health_degraded';

export interface AlertInput {
  /** What it is about: an alert with the same key is not sent again before `repeatAfterMs`. */
  key: string;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  detail?: string;
  /** How long before the same key may be sent again. Absent: never, until `resolve(key)`. */
  repeatAfterMs?: number;
}

export interface AlertRecord {
  id: number;
  at: number;
  key: string;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  detail: string;
  /** Set when the condition it reported has ended. */
  resolvedAt: number | null;
  /** Whether a webhook was told. */
  delivered: boolean;
}

export interface AlertsOptions {
  /** Where to POST each alert. Absent: log and `recent()` only. */
  webhookUrl?: string;
  /** Injected in tests. */
  fetch?: typeof fetch;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
  /** Callback fired for every raised alert (used by ChannelGateway). */
  onAlert?: (record: AlertRecord) => void;
  /** How many alerts `recent()` keeps. Default 50. */
  keep?: number;
  /** How long to wait for the webhook. Default 5 seconds. */
  timeoutMs?: number;
  /** How long to wait before trying a webhook that failed again. Default one minute. */
  retryMs?: number;
  /** Consecutive failed deliveries that stop the webhook (the circuit opens). Default 3. */
  breakerThreshold?: number;
  /** How long a webhook that kept failing is left alone before one probe. Default 5 minutes; doubles per trip. */
  breakerCooldownMs?: number;
  /** How long a webhook that answered 404/410 (the URL is gone) is left alone. Default one hour. */
  deadWebhookCooldownMs?: number;
  /** Optional SQLite path for persisting alert history and dedupe windows across restarts. */
  dbPath?: string;
}

/** What the webhook circuit breaker is doing. */
export interface WebhookBreakerState {
  /** Deliveries are skipped until `retryAt`. */
  open: boolean;
  failures: number;
  /** When the next probe is allowed, or null while the circuit is closed. */
  retryAt: number | null;
}

/** An answer that says the URL itself is wrong, so retrying it soon cannot help. */
const WEBHOOK_GONE = new Set([404, 410]);
const MAX_BREAKER_COOLDOWN_MS = 3_600_000;

const MAX_TITLE = 200;
const MAX_DETAIL = 500;

const clip = (text: string, chars: number): string => {
  const flat = String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim();
  return flat.length > chars ? `${flat.slice(0, chars - 3)}...` : flat;
};

/** The URL if it is an http(s) one, else undefined. A webhook is something the operator set, but a typo must not be fetched as a file path. */
export function webhookFrom(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export class Alerts {
  private readonly webhookUrl: string | undefined;
  private readonly send: typeof fetch;
  private readonly clock: () => number;
  private readonly log: NonNullable<AlertsOptions['log']>;
  private readonly keep: number;
  private readonly timeoutMs: number;
  private readonly retryMs: number;
  private readonly breakerThreshold: number;
  private readonly breakerCooldownMs: number;
  private readonly deadCooldownMs: number;
  /** Failed deliveries in a row, the times the circuit has opened since a delivery last worked, and when it may be probed. */
  private failures = 0;
  private trips = 0;
  private breakerUntil = 0;
  private readonly records: AlertRecord[] = [];
  /** When each key may be raised again. Infinity: not until resolved. */
  private readonly quietUntil = new Map<string, number>();
  private nextId = 1;
  private db: Database.Database | null = null;

  private readonly listeners: Array<(record: AlertRecord) => void> = [];

  constructor(options: AlertsOptions = {}) {
    this.webhookUrl = options.webhookUrl;
    this.send = options.fetch ?? fetch;
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Alerts] ${message}`));
    this.keep = options.keep ?? 50;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.retryMs = options.retryMs ?? 60_000;
    this.breakerThreshold = options.breakerThreshold ?? 3;
    this.breakerCooldownMs = options.breakerCooldownMs ?? 300_000;
    this.deadCooldownMs = options.deadWebhookCooldownMs ?? MAX_BREAKER_COOLDOWN_MS;
    if (options.onAlert) {
      this.listeners.push(options.onAlert);
    }
    if (options.dbPath) {
      this.initDb(options.dbPath);
    }
  }

  private initDb(dbPath: string): void {
    this.db = openDatabase(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS board_alerts (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        key TEXT NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        resolved_at INTEGER,
        delivered INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS board_alert_quiet (
        key TEXT PRIMARY KEY,
        quiet_until REAL NOT NULL
      );
    `);
    const rows = this.db
      .prepare('SELECT id, at, key, kind, severity, title, detail, resolved_at, delivered FROM board_alerts ORDER BY id ASC')
      .all() as Array<Record<string, any>>;
    for (const r of rows.slice(-this.keep)) {
      this.records.push({
        id: Number(r.id),
        at: Number(r.at),
        key: String(r.key),
        kind: r.kind as AlertKind,
        severity: r.severity as AlertSeverity,
        title: String(r.title),
        detail: String(r.detail),
        resolvedAt: r.resolved_at === null ? null : Number(r.resolved_at),
        delivered: Boolean(r.delivered),
      });
    }
    if (rows.length > 0) {
      this.nextId = Number(rows[rows.length - 1].id) + 1;
    }
    const quietRows = this.db.prepare('SELECT key, quiet_until FROM board_alert_quiet').all() as Array<{ key: string; quiet_until: number }>;
    for (const q of quietRows) {
      this.quietUntil.set(q.key, q.quiet_until < 0 ? Infinity : q.quiet_until);
    }
  }

  private persistAlert(record: AlertRecord): void {
    if (!this.db) return;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO board_alerts (id, at, key, kind, severity, title, detail, resolved_at, delivered) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(record.id, record.at, record.key, record.kind, record.severity, record.title, record.detail, record.resolvedAt, record.delivered ? 1 : 0);
    // Keep table bounded to `this.keep` most recent rows
    this.db
      .prepare('DELETE FROM board_alerts WHERE id NOT IN (SELECT id FROM board_alerts ORDER BY id DESC LIMIT ?)')
      .run(this.keep);
  }

  private persistQuiet(key: string, until: number | null): void {
    if (!this.db) return;
    if (until === null) {
      this.db.prepare('DELETE FROM board_alert_quiet WHERE key = ?').run(key);
    } else {
      this.db.prepare('INSERT OR REPLACE INTO board_alert_quiet (key, quiet_until) VALUES (?, ?)').run(key, Number.isFinite(until) ? until : -1);
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  /** Registers a listener called synchronously whenever an alert is raised. Returns an unregister function. */
  addListener(listener: (record: AlertRecord) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  /** Whether alerts also go to a webhook. */
  get webhook(): boolean {
    return this.webhookUrl !== undefined;
  }

  /** Raises an alert unless its key is still quiet. Returns whether it was raised. Never throws. */
  raise(input: AlertInput): boolean {
    const now = this.clock();
    if ((this.quietUntil.get(input.key) ?? 0) > now) return false;
    const until = input.repeatAfterMs === undefined ? Infinity : now + input.repeatAfterMs;
    this.quietUntil.set(input.key, until);
    this.persistQuiet(input.key, until);

    const record: AlertRecord = {
      id: this.nextId++,
      at: now,
      key: input.key,
      kind: input.kind,
      severity: input.severity,
      title: clip(input.title, MAX_TITLE),
      detail: clip(input.detail ?? '', MAX_DETAIL),
      resolvedAt: null,
      delivered: false,
    };
    this.records.push(record);
    if (this.records.length > this.keep) this.records.splice(0, this.records.length - this.keep);
    this.persistAlert(record);
    this.log(record.severity === 'info' ? 'info' : 'warn', `${record.title}${record.detail ? `: ${record.detail}` : ''}`);
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch (err) {
        this.log('warn', `alert listener failed: ${err}`);
      }
    }
    if (this.webhookUrl) void this.deliver(record);
    return true;
  }

  /** The condition behind `key` has ended: the alert is marked so, and the key may be raised again at once. */
  resolve(key: string): void {
    if (!this.quietUntil.delete(key)) return;
    this.persistQuiet(key, null);
    const now = this.clock();
    for (const record of this.records) {
      if (record.key === key && record.resolvedAt === null) {
        record.resolvedAt = now;
        this.persistAlert(record);
      }
    }
  }

  /** Newest last. */
  recent(): AlertRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  /** Whether deliveries are being skipped because the webhook kept failing. */
  webhookBreaker(): WebhookBreakerState {
    const open = this.breakerUntil > this.clock();
    return { open, failures: this.failures, retryAt: open ? this.breakerUntil : null };
  }

  /**
   * Sends a message that is longer than an alert (the morning digest) to the webhook and says whether it arrived. It shares the
   * alerts' circuit breaker, so a dead webhook is not hit by the digest either. Never throws; false when there is no webhook, the
   * circuit is open or the POST failed (the caller decides when to try again).
   */
  async push(message: { kind: string; title: string; text: string; key?: string; slack?: { text: string; blocks: unknown[] } }): Promise<boolean> {
    if (!this.webhookUrl) return false;
    const content = `[sentinel] ${message.text}`;
    // Slack renders `blocks` and uses `text` only for notifications; Discord reads `content` (markdown). One body serves both.
    const text = message.slack ? `[sentinel] ${message.slack.text}` : content;
    const body = { text, content, ...(message.slack ? { blocks: message.slack.blocks } : {}), kind: message.kind, severity: 'info', title: message.title, detail: '', key: message.key ?? message.kind, at: new Date(this.clock()).toISOString() };
    return (await this.transmit(body, message.title)) === 'sent';
  }

  private async deliver(record: AlertRecord): Promise<void> {
    const text = `[sentinel] ${record.title}${record.detail ? ` - ${record.detail}` : ''}`;
    const body = { text, content: text, kind: record.kind, severity: record.severity, title: record.title, detail: record.detail, key: record.key, at: new Date(record.at).toISOString() };
    const outcome = await this.transmit(body, record.title);
    if (outcome === 'sent') {
      record.delivered = true;
      this.persistAlert(record);
    }
    // Another try on the next raise, but not at every tick
    else if (outcome === 'failed' && this.quietUntil.has(record.key)) {
      const nextQuiet = Math.min(this.quietUntil.get(record.key)!, this.clock() + this.retryMs);
      this.quietUntil.set(record.key, nextQuiet);
      this.persistQuiet(record.key, nextQuiet);
    }
  }

  /** One POST to the webhook with the circuit breaker around it: `skipped` (circuit open), `sent`, `failed` or `tripped` (this failure opened the circuit). */
  private async transmit(body: Record<string, unknown>, label: string): Promise<'sent' | 'skipped' | 'failed' | 'tripped'> {
    // Circuit open: the alert is in the log and `recent()`; the dead webhook is not hit again until its cooldown ends
    if (this.breakerUntil > this.clock()) return 'skipped';
    try {
      const response = await this.send(this.webhookUrl!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) throw Object.assign(new Error(`the webhook answered ${response.status}`), { status: response.status });
      if (this.failures > 0 || this.trips > 0) this.log('info', 'the alert webhook works again');
      this.failures = 0;
      this.trips = 0;
      return 'sent';
    } catch (err) {
      this.log('warn', `could not send the alert '${label}' to the webhook: ${(err as Error)?.message ?? String(err)}`);
      this.failures++;
      const gone = WEBHOOK_GONE.has((err as { status?: number })?.status ?? 0);
      if (gone || this.failures >= this.breakerThreshold) {
        // Stop sending: a dead URL answers 404 every time, and every retry would raise, log and push the same alert again
        this.trips++;
        const cooldown = gone ? this.deadCooldownMs : Math.min(this.breakerCooldownMs * 2 ** (this.trips - 1), MAX_BREAKER_COOLDOWN_MS);
        this.breakerUntil = this.clock() + cooldown;
        this.log('warn', `the alert webhook ${gone ? 'is gone (404/410)' : `failed ${this.failures} times in a row`}; alerts go to the log only for ${Math.round(cooldown / 60_000)} min, then it is tried once more`);
        return 'tripped';
      }
      return 'failed';
    }
  }
}

/** The alerts a server uses: a webhook from `PIPELINE_ALERT_WEBHOOK` when it is set to an http(s) URL. */
export function alertsFromEnv(env: NodeJS.ProcessEnv = process.env, log?: AlertsOptions['log']): Alerts {
  const setting = env.PIPELINE_ALERT_WEBHOOK;
  const webhookUrl = webhookFrom(setting);
  if (setting?.trim() && !webhookUrl) (log ?? ((_l, m) => console.warn(`[Alerts] ${m}`)))('warn', 'PIPELINE_ALERT_WEBHOOK is not an http(s) URL, so alerts go to the log only');
  const explicitDb = env.PIPELINE_ALERTS_DB?.trim();
  const useDisk = !env.VITEST && !/^(off|0|false|no)$/i.test(explicitDb ?? env.PIPELINE_MEMORY_DB?.trim() ?? '');
  const dbPath = explicitDb && !/^(off|0|false|no)$/i.test(explicitDb) ? explicitDb : useDisk ? `${getDbDir(env)}/alerts.db` : undefined;
  return new Alerts({ webhookUrl, log, dbPath });
}
