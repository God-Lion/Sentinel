/**
 * Telegram Bot API channel adapter.
 *
 * Supports both long-polling and incoming webhooks via Telegram Bot API.
 * Uses native fetch with zero extra runtime dependencies.
 */
import { allowUnsignedWebhooks, safeEqual, UNSIGNED_WEBHOOK_MESSAGE } from '../../security/webhook_auth.js';
import type { ChannelAdapter, InboundMessage, MessageKind, OutboundMessage } from '../types.js';

export interface TelegramAdapterOptions {
  token: string;
  apiBaseUrl?: string;
  webhookSecret?: string;
  alertChatId?: string;
  polling?: boolean;
  pollingIntervalMs?: number;
  fetch?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramChat {
  id: number | string;
  type: string;
  title?: string;
  username?: string;
}

interface TelegramVoice {
  file_id: string;
  duration?: number;
  mime_type?: string;
  file_size?: number;
}

interface TelegramPhotoSize {
  file_id: string;
  file_size?: number;
  width: number;
  height: number;
}

interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  voice?: TelegramVoice;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  reply_to_message?: TelegramMessage;
}

/** A tap on an inline button. `data` is what the button was sent with (`approve:<id>`). */
interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

/** The verbs a button may carry, and what each is for the gateway. Anything else a callback says is ignored. */
const BUTTON_COMMANDS = new Set(['approve', 'reject', 'revise', 'extend']);
const BUTTON_ARGUMENT = /^[\w.-]{1,40}$/;

interface TelegramUpdate {
  update_id: number;
  callback_query?: TelegramCallbackQuery;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
}

export class TelegramAdapter implements ChannelAdapter {
  readonly id = 'telegram' as const;
  readonly name = 'Telegram Bot';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void = () => {};

  private readonly token: string;
  private readonly baseUrl: string;
  private readonly webhookSecret?: string;
  readonly alertChatId?: string;
  private readonly pollingEnabled: boolean;
  private readonly pollingIntervalMs: number;
  private readonly sendHttp: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

  private pollAbortController?: AbortController;
  private pollOffset = 0;
  private isPolling = false;

  constructor(options: TelegramAdapterOptions) {
    this.token = options.token;
    this.baseUrl = (options.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.webhookSecret = options.webhookSecret;
    this.alertChatId = options.alertChatId;
    this.pollingEnabled = options.polling ?? false;
    this.pollingIntervalMs = options.pollingIntervalMs ?? 2000;
    this.sendHttp = options.fetch ?? fetch;
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[TelegramAdapter] ${msg}`);
    });
  }

  get connected(): boolean {
    return this._connected;
  }

  async start(): Promise<void> {
    if (!this.token) {
      throw new Error('TelegramAdapter requires a valid bot token to start');
    }

    try {
      const res = await this.callApi<{ id: number; username: string }>('getMe');
      this.log('info', `Connected as @${res.username} (${res.id})`);
      this._connected = true;
    } catch (err: any) {
      this._connected = false;
      this.log('error', `Failed to connect to Telegram API: ${err?.message ?? err}`);
      throw err;
    }

    if (this.pollingEnabled) {
      this.startPolling();
    }
  }

  async stop(): Promise<void> {
    this.stopPolling();
    this._connected = false;
  }

  async send(threadId: string, message: OutboundMessage): Promise<void> {
    if (!this.token) throw new Error('Telegram token not configured');

    const chatId = threadId || this.alertChatId;
    if (!chatId) throw new Error('No recipient chat ID specified for Telegram send');

    const body: Record<string, unknown> = {
      chat_id: chatId,
    };

    if (message.replyTo) {
      const replyId = Number(message.replyTo);
      if (!Number.isNaN(replyId)) {
        body.reply_to_message_id = replyId;
      }
    }

    // Buttons under the message: a tap comes back as a callback query, handled in `buttonTap`
    const buttons = message.card?.actions.map((a) => ({ text: a.label, callback_data: `${a.id}:${a.value ?? a.initiativeId}`.slice(0, 64) }));
    if (buttons?.length) {
      const rows: Array<typeof buttons> = [];
      for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
      body.reply_markup = { inline_keyboard: rows };
    }

    // Try sending markdown first if present
    if (message.markdown) {
      body.text = message.markdown;
      body.parse_mode = 'Markdown';
      try {
        await this.callApi('sendMessage', body);
        return;
      } catch (err: any) {
        this.log('warn', `Markdown sendMessage failed (${err?.message}), falling back to plain text`);
      }
    }

    // Fallback or plain text send
    body.text = message.text;
    delete body.parse_mode;
    await this.callApi('sendMessage', body);
  }

  /** Handles incoming webhook payload directly from HTTP server */
  async handleWebhookPayload(body: unknown, secret?: string): Promise<{ ok: boolean; status?: number; error?: string }> {
    if (!this.webhookSecret && !allowUnsignedWebhooks()) {
      return { ok: false, status: 401, error: UNSIGNED_WEBHOOK_MESSAGE };
    }
    if (this.webhookSecret && !safeEqual(secret, this.webhookSecret)) {
      return { ok: false, status: 401, error: 'Unauthorized webhook secret' };
    }

    const updates = Array.isArray(body) ? (body as TelegramUpdate[]) : [body as TelegramUpdate];
    for (const update of updates) {
      if (update && typeof update === 'object') {
        this.processUpdate(update);
      }
    }

    return { ok: true, status: 200 };
  }

  private startPolling(): void {
    if (this.isPolling) return;
    this.isPolling = true;
    this.pollAbortController = new AbortController();

    const poll = async () => {
      while (this.isPolling) {
        try {
          const updates = await this.callApi<TelegramUpdate[]>('getUpdates', {
            offset: this.pollOffset,
            timeout: 10,
          }, this.pollAbortController?.signal);

          if (Array.isArray(updates)) {
            for (const update of updates) {
              if (update.update_id >= this.pollOffset) {
                this.pollOffset = update.update_id + 1;
              }
              this.processUpdate(update);
            }
          }
        } catch (err: any) {
          if (this.pollAbortController?.signal.aborted) break;
          this.log('warn', `Polling error: ${err?.message ?? err}`);
          await new Promise((r) => setTimeout(r, this.pollingIntervalMs));
        }
      }
    };

    void poll();
  }

  private stopPolling(): void {
    this.isPolling = false;
    if (this.pollAbortController) {
      this.pollAbortController.abort();
      this.pollAbortController = undefined;
    }
  }

  /**
   * A tap on a button, as the chat command it stands for. The platform says who tapped (`from`), and the gateway decides whether that
   * account is the owner's; the tap is acknowledged either way so the button stops spinning.
   */
  private buttonTap(query: TelegramCallbackQuery): void {
    const [verb, argument] = (query.data ?? '').split(':');
    const ackText = !BUTTON_COMMANDS.has(verb) ? undefined : verb === 'revise' ? `Send /revise ${argument ?? ''} <notes> with your feedback`.trim() : `Processing ${verb}...`;
    void this.callApi('answerCallbackQuery', { callback_query_id: query.id, ...(ackText && { text: ackText }) }).catch(() => undefined);
    if (!BUTTON_COMMANDS.has(verb) || !argument || !BUTTON_ARGUMENT.test(argument)) return;
    this.onMessage({
      channel: 'telegram',
      threadId: String(query.message?.chat.id ?? query.from.id),
      userId: String(query.from.id),
      userName: query.from.username ?? query.from.first_name,
      text: `/${verb} ${argument}`,
      kind: 'command',
      raw: query,
      timestamp: Date.now(),
      commandSource: 'telegram',
      trustTier: 'T2_AUTHENTICATED_USER',
    });
  }

  private processUpdate(update: TelegramUpdate): void {
    if (update.callback_query) {
      this.buttonTap(update.callback_query);
      return;
    }
    const rawMsg = update.message ?? update.channel_post ?? update.edited_message;
    if (!rawMsg) return;

    const threadId = String(rawMsg.chat.id);
    const userId = String(rawMsg.from?.id ?? rawMsg.chat.id);
    const userName = rawMsg.from?.username ?? rawMsg.from?.first_name ?? (typeof rawMsg.chat.title === 'string' ? rawMsg.chat.title : undefined);
    const text = rawMsg.text ?? rawMsg.caption;

    let kind: MessageKind = 'text';
    if (rawMsg.voice) {
      kind = 'voice';
    } else if (text?.startsWith('/')) {
      kind = 'command';
    } else if (rawMsg.photo && rawMsg.photo.length > 0) {
      kind = 'image';
    } else if (rawMsg.document) {
      kind = 'file';
    }

    const inbound: InboundMessage = {
      channel: 'telegram',
      threadId,
      userId,
      userName,
      text,
      kind,
      replyTo: rawMsg.reply_to_message ? String(rawMsg.reply_to_message.message_id) : undefined,
      raw: update,
      timestamp: (rawMsg.date || Math.floor(Date.now() / 1000)) * 1000,
      commandSource: rawMsg.voice ? 'voice' : 'telegram',
      trustTier: 'T2_AUTHENTICATED_USER',
    };

    this.onMessage(inbound);
  }

  private async callApi<T = unknown>(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const url = `${this.baseUrl}/bot${this.token}/${method}`;
    const res = await this.sendHttp(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: params ? JSON.stringify(params) : undefined,
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Telegram API ${method} failed (${res.status}): ${errText}`);
    }

    const json = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!json.ok) {
      throw new Error(`Telegram API ${method} error: ${json.description ?? 'Unknown error'}`);
    }

    return json.result;
  }
}
