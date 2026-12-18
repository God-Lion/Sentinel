/**
 * Starts Seraph's live awareness on a server: the sources that publish to the bus, the situation model, the notifier and the live
 * graph refresh. `createServer` calls `startPresence` once; the routes and the chat snapshot reach it through `getPresence()`.
 *
 * Settings (all optional):
 *   PIPELINE_PRESENCE=0                    turns the whole layer off
 *   PIPELINE_PRESENCE_NOTIFY_MIN=0.6       salience from which Seraph tells the owner unprompted
 *   PIPELINE_PRESENCE_COALESCE_MS=15000    events this close together are told together
 *   PIPELINE_PRESENCE_MAX_PER_HOUR=12      notices an hour at most (critical alerts are not counted out)
 *   PIPELINE_PRESENCE_QUIET=22:00-07:00    no notices in these hours, except critical alerts; held ones go out after
 *   PIPELINE_PRESENCE_CHANNELS=telegram    chat channels that also get the notices (alerts excluded: they already go there)
 *   PIPELINE_GRAPH_LIVE_REFRESH=0          leaves code-graph refresh to the idle job
 *   PIPELINE_GRAPH_REFRESH_DEBOUNCE_MS=20000
 *   PIPELINE_PRESENCE_WATCH=1              watches the workspace folder for file changes (opt-in)
 *   PIPELINE_PRESENCE_WATCH_DEBOUNCE_MS=2000
 *   PIPELINE_CODEBASE_WATCH=0              turns off the passive awareness of repository updates (git HEAD moves); see codebase_watch.ts
 *   PIPELINE_CODEBASE_WATCH_ROOTS=a,b      checkouts to watch (default: the workspace folder)
 *   PIPELINE_CODEBASE_WATCH_POLL_MS=15000 / _DEBOUNCE_MS=3000 / _COOLDOWN_MS=60000
 */
import type { Alerts } from '../board/alerts.js';
import type { BoardService } from '../board/service.js';
import type { ActivitySource } from '../channels/activity.js';
import type { ChannelAdapter, ChannelId } from '../channels/types.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import { getPresenceBus, type PresenceBus } from './bus.js';
import { cardsFor } from './cards.js';
import { GraphFreshness } from './graph_freshness.js';
import { CodebaseWatcher, type CodebaseStore } from './codebase_watch.js';
import { PresenceNotifier, parseQuietHours, renderNotice, type Notice, type QuietHours } from './notifier.js';
import { SituationModel } from './situation.js';
import { WorkspaceWatcher } from './workspace_watch.js';
import { getSlmScheduler } from '../models/slm_lanes.js';

export interface PresenceSettings {
  enabled: boolean;
  threshold: number;
  coalesceMs: number;
  maxPerHour: number;
  quiet?: QuietHours;
  channels: ChannelId[];
  liveGraphRefresh: boolean;
  graphDebounceMs: number;
  watchWorkspace: boolean;
  watchDebounceMs: number;
  codebaseWatch: boolean;
  codebaseRoots: string[];
  codebasePollMs: number;
  codebaseDebounceMs: number;
  codebaseCooldownMs: number;
}

const off = (raw: string | undefined) => /^(0|off|false|no|disabled?)$/i.test(raw?.trim() ?? '');

export function presenceSettings(env: NodeJS.ProcessEnv = process.env): PresenceSettings {
  const num = (raw: string | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const n = Number(raw);
    return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  return {
    enabled: !off(env.PIPELINE_PRESENCE),
    threshold: num(env.PIPELINE_PRESENCE_NOTIFY_MIN, 0.6, 0, 1),
    coalesceMs: num(env.PIPELINE_PRESENCE_COALESCE_MS, 15_000, 0),
    maxPerHour: Math.floor(num(env.PIPELINE_PRESENCE_MAX_PER_HOUR, 12, 1)),
    quiet: parseQuietHours(env.PIPELINE_PRESENCE_QUIET),
    channels: (env.PIPELINE_PRESENCE_CHANNELS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean) as ChannelId[],
    liveGraphRefresh: !off(env.PIPELINE_GRAPH_LIVE_REFRESH),
    graphDebounceMs: num(env.PIPELINE_GRAPH_REFRESH_DEBOUNCE_MS, 20_000, 0),
    watchWorkspace: /^(1|on|true|yes)$/i.test(env.PIPELINE_PRESENCE_WATCH?.trim() ?? ''),
    watchDebounceMs: num(env.PIPELINE_PRESENCE_WATCH_DEBOUNCE_MS, 2000, 0),
    codebaseWatch: !off(env.PIPELINE_CODEBASE_WATCH),
    codebaseRoots: (env.PIPELINE_CODEBASE_WATCH_ROOTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    codebasePollMs: num(env.PIPELINE_CODEBASE_WATCH_POLL_MS, 15_000, 1000),
    codebaseDebounceMs: num(env.PIPELINE_CODEBASE_WATCH_DEBOUNCE_MS, 3000, 0),
    codebaseCooldownMs: num(env.PIPELINE_CODEBASE_WATCH_COOLDOWN_MS, 60_000, 0),
  };
}

export interface PresenceRuntime {
  bus: PresenceBus;
  situation: SituationModel;
  notifier: PresenceNotifier;
  graph?: GraphFreshness;
  watcher?: WorkspaceWatcher;
  codebase?: CodebaseWatcher;
  settings: PresenceSettings;
  stop(): Promise<void>;
}

export interface StartPresenceOptions {
  bus?: PresenceBus;
  board?: Pick<BoardService, 'onSettled' | 'get'>;
  alerts?: Pick<Alerts, 'addListener'>;
  scheduler?: Pick<Scheduler, 'onEvent'>;
  activity?: ActivitySource;
  /** The folders `PIPELINE_PRESENCE_WATCH` watches. */
  watchRoots?: () => string[];
  /** The chat channels a notice may also go to (`PIPELINE_PRESENCE_CHANNELS`). */
  adapterFor?: (id: ChannelId) => Pick<ChannelAdapter, 'connected' | 'send'> | undefined;
  /** Where the idle job keeps graph refresh times, so it does not redo a live refresh. */
  graphStore?: CodebaseStore;
  settings?: PresenceSettings;
  log?: (level: 'info' | 'warn', message: string) => void;
}

/** Notices on chat channels leave out alerts: the gateway already sends every alert to every connected channel. */
export function channelText(notice: Notice): string | undefined {
  const items = notice.items.filter((i) => i.kind !== 'alert.raised');
  return items.length ? `Seraph: ${renderNotice(items)}` : undefined;
}

export function startPresence(options: StartPresenceOptions = {}): PresenceRuntime {
  const settings = options.settings ?? presenceSettings();
  const bus = options.bus ?? getPresenceBus();
  const log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Presence] ${message}`));
  const stops: Array<() => void> = [];

  const isBoardTask = (id: string): boolean => {
    try {
      return Boolean(options.board?.get(id));
    } catch {
      return false;
    }
  };

  if (options.board) {
    const board = options.board;
    stops.push(
      board.onSettled((event) => {
        let title = event.taskId;
        let app = '';
        let note: string | undefined;
        try {
          const task = board.get(event.taskId);
          title = task.title;
          app = task.app;
          note = task.note || undefined;
        } catch {
          // the card is gone; the event still says what ended
        }
        bus.publish({ kind: 'task.settled', taskId: event.taskId, title, app, outcome: event.outcome, trigger: event.trigger, transient: event.transient, ...(note && { note }) });
      })
    );
  }
  if (options.alerts) {
    stops.push(
      options.alerts.addListener((record) =>
        bus.publish({ kind: 'alert.raised', key: record.key, alertKind: record.kind, severity: record.severity, title: record.title, detail: record.detail })
      )
    );
  }

  if (options.scheduler) {
    stops.push(
      options.scheduler.onEvent((e) =>
        bus.publish({
          kind: 'schedule.event',
          scheduleId: e.scheduleId,
          name: e.name,
          state: e.state,
          ...(e.initiativeId && { initiativeId: e.initiativeId }),
          ...(e.detail && { detail: e.detail }),
          ...(e.disabled && { disabled: true }),
        })
      )
    );
  }

  const situation = new SituationModel({ bus, activity: options.activity, isBoardTask, notableFrom: settings.threshold }).start();

  const deliver = settings.channels.length && options.adapterFor
    ? async (notice: Notice) => {
        const text = channelText(notice);
        if (!text) return;
        for (const id of settings.channels) {
          const adapter = options.adapterFor!(id);
          if (!adapter?.connected) continue;
          try {
            await adapter.send('', { text });
            // Telegram renders buttons the same way for everyone; the other channels have their own card formats
            if (id === 'telegram') for (const { text: line, card } of cardsFor(notice.items)) await adapter.send('', { text: line, card });
          } catch (err) {
            log('warn', `could not send a notice to ${id}: ${(err as Error)?.message ?? err}`);
          }
        }
      }
    : undefined;

  const notifier = new PresenceNotifier({
    situation,
    threshold: settings.threshold,
    coalesceMs: settings.coalesceMs,
    maxPerHour: settings.maxPerHour,
    quiet: settings.quiet,
    deliver,
  }).start();

  const graph = settings.liveGraphRefresh
    ? new GraphFreshness({ bus, debounceMs: settings.graphDebounceMs, store: options.graphStore, log: (level, message) => log(level, `graph: ${message}`) }).start()
    : undefined;

  let watcher: WorkspaceWatcher | undefined;
  if (settings.watchWorkspace && options.watchRoots) {
    watcher = new WorkspaceWatcher({ bus, roots: options.watchRoots, debounceMs: settings.watchDebounceMs, log: (level, message) => log(level, `watch: ${message}`) });
    watcher.start();
  }

  let codebase: CodebaseWatcher | undefined;
  const codebaseRoots = settings.codebaseRoots.length ? () => settings.codebaseRoots : options.watchRoots;
  if (settings.codebaseWatch && codebaseRoots) {
    codebase = new CodebaseWatcher({
      bus,
      roots: codebaseRoots,
      store: options.graphStore,
      pollMs: settings.codebasePollMs,
      debounceMs: settings.codebaseDebounceMs,
      cooldownMs: settings.codebaseCooldownMs,
      log: (level, message) => log(level, `codebase: ${message}`),
    });
    void codebase.start().catch((err) => log('warn', `codebase: could not start: ${(err as Error)?.message ?? err}`));
  }

  stops.push(getSlmScheduler().subscribeTelemetry((event) => bus.publish(event)));

  const runtime: PresenceRuntime = {
    bus,
    situation,
    notifier,
    graph,
    watcher,
    codebase,
    settings,
    async stop() {
      for (const stop of stops) stop();
      watcher?.stop();
      codebase?.stop();
      notifier.stop();
      situation.stop();
      await graph?.stop();
      if (current === runtime) current = undefined;
    },
  };
  current = runtime;
  return runtime;
}

let current: PresenceRuntime | undefined;

/** The presence layer of the server that started last, if it is on. */
export function getPresence(): PresenceRuntime | undefined {
  return current;
}
