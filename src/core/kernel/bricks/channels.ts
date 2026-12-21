/**
 * Lazy LegoBrick descriptors for all 8 channel adapters.
 * Each adapter is dynamically imported ONLY when activated, keeping unplugged
 * channels at zero RAM, zero boot time, and zero attack surface.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';
import type { ChannelAdapter } from '../../channels/types.js';

function makeAdapterBrick<TConfig>(spec: {
  id: string;
  capability: string;
  egressHosts: string[];
  envKeys: string[];
  configSchema: z.ZodType<TConfig>;
  create: (config: TConfig, scopedFetch: typeof globalThis.fetch) => Promise<ChannelAdapter>;
}): LazyBrickDescriptor<TConfig> {
  return {
    id: spec.id,
    version: '1.0.0',
    provides: [spec.capability],
    activation: 'lazy',
    permissions: spec.egressHosts.length ? [{ kind: 'egress', hosts: spec.egressHosts }] : [],
    envKeys: spec.envKeys,
    load: async (): Promise<LegoBrick<TConfig>> => ({
      id: spec.id,
      version: '1.0.0',
      provides: [spec.capability],
      activation: 'lazy',
      permissions: spec.egressHosts.length ? [{ kind: 'egress', hosts: spec.egressHosts }] : [],
      envKeys: spec.envKeys,
      configSchema: spec.configSchema,
      async mount(ctx) {
        const adapter = await spec.create(ctx.config, ctx.fetch);
        await adapter.start();
        return {
          exports: { [spec.capability]: adapter },
          health: () => ({ status: adapter.connected ? 'ok' : 'degraded' }),
          dispose: async () => {
            await adapter.stop();
          },
        };
      },
    }),
  };
}

export const webAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-web',
  capability: 'channel:web',
  egressHosts: [],
  envKeys: [],
  configSchema: z.object({}).default({}),
  create: async () => {
    const { WebAdapter } = await import('../../channels/adapters/web.js');
    return new WebAdapter();
  },
});

export const webhookAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-webhook',
  capability: 'channel:webhook',
  egressHosts: [],
  envKeys: ['CHANNELS_WEBHOOK_SECRET', 'CHANNELS_WEBHOOK_CALLBACK_URL'],
  configSchema: z.object({ secret: z.string().optional(), callbackUrl: z.string().optional() }).default({}),
  create: async (cfg, scopedFetch) => {
    const { WebhookAdapter } = await import('../../channels/adapters/webhook.js');
    return new WebhookAdapter({ ...cfg, fetch: scopedFetch });
  },
});

export const slackAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-slack',
  capability: 'channel:slack',
  egressHosts: ['slack.com'],
  envKeys: ['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET'],
  configSchema: z
    .object({ botToken: z.string().optional(), signingSecret: z.string().optional(), webhookUrl: z.string().optional() })
    .default({}),
  create: async (cfg, scopedFetch) => {
    const { SlackAdapter } = await import('../../channels/adapters/slack.js');
    return new SlackAdapter({ ...cfg, fetch: scopedFetch });
  },
});

export const teamsAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-teams',
  capability: 'channel:teams',
  egressHosts: ['smba.trafficmanager.net'],
  envKeys: ['TEAMS_WEBHOOK_URL', 'TEAMS_APP_ID', 'TEAMS_APP_PASSWORD'],
  configSchema: z
    .object({ webhookUrl: z.string().optional(), appId: z.string().optional(), appPassword: z.string().optional() })
    .default({}),
  create: async (cfg, scopedFetch) => {
    const { TeamsAdapter } = await import('../../channels/adapters/teams.js');
    return new TeamsAdapter({ ...cfg, fetch: scopedFetch });
  },
});

export const telegramAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-telegram',
  capability: 'channel:telegram',
  egressHosts: ['api.telegram.org'],
  envKeys: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_ALERT_CHAT_ID'],
  configSchema: z
    .object({ token: z.string().default(''), webhookSecret: z.string().optional(), alertChatId: z.string().optional() })
    .default({ token: '' }),
  create: async (cfg, scopedFetch) => {
    const { TelegramAdapter } = await import('../../channels/adapters/telegram.js');
    return new TelegramAdapter({ ...cfg, fetch: scopedFetch });
  },
});

export const discordAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-discord',
  capability: 'channel:discord',
  egressHosts: ['discord.com'],
  envKeys: ['DISCORD_BOT_TOKEN', 'DISCORD_PUBLIC_KEY', 'DISCORD_ALERT_CHANNEL_ID'],
  configSchema: z
    .object({ botToken: z.string().optional(), publicKeyHex: z.string().optional(), alertChannelId: z.string().optional() })
    .default({}),
  create: async (cfg, scopedFetch) => {
    const { DiscordAdapter } = await import('../../channels/adapters/discord.js');
    return new DiscordAdapter({ ...cfg, fetch: scopedFetch });
  },
});

export const whatsappAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-whatsapp',
  capability: 'channel:whatsapp',
  egressHosts: ['graph.facebook.com'],
  envKeys: ['WHATSAPP_TOKEN', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'],
  configSchema: z
    .object({
      accessToken: z.string().optional(),
      phoneNumberId: z.string().optional(),
      appSecret: z.string().optional(),
      verifyToken: z.string().optional(),
      defaultToPhone: z.string().optional(),
    })
    .default({}),
  create: async (cfg, scopedFetch) => {
    const { WhatsAppAdapter } = await import('../../channels/adapters/whatsapp.js');
    return new WhatsAppAdapter({ ...cfg, fetch: scopedFetch });
  },
});

export const emailAdapterBrick = makeAdapterBrick({
  id: 'chan:adapter-email',
  capability: 'channel:email',
  egressHosts: [],
  envKeys: ['EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER', 'EMAIL_PASSWORD', 'EMAIL_FROM_ADDRESS', 'EMAIL_ALLOWED_SENDERS'],
  configSchema: z
    .object({
      fromAddress: z.string().optional(),
      fromName: z.string().optional(),
      allowedSenders: z.array(z.string()).optional(),
      allowAllSenders: z.boolean().default(false),
      pollIntervalMs: z.number().int().min(0).default(0),
      pollerConfig: z
        .object({
          host: z.string().optional(),
          port: z.number().int().positive().optional(),
          user: z.string().optional(),
          password: z.string().optional(),
          pollIntervalMs: z.number().int().positive().optional(),
          filterKeywords: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .default({ allowAllSenders: false, pollIntervalMs: 0 }),
  create: async (cfg) => {
    const { EmailAdapter } = await import('../../channels/adapters/email.js');
    const envAllowed = process.env.EMAIL_ALLOWED_SENDERS
      ? process.env.EMAIL_ALLOWED_SENDERS.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    return new EmailAdapter({
      fromAddress: cfg.fromAddress ?? process.env.EMAIL_FROM_ADDRESS ?? process.env.EMAIL_USER,
      fromName: cfg.fromName,
      allowedSenders: cfg.allowedSenders ?? envAllowed,
      allowAllSenders: cfg.allowAllSenders,
      pollIntervalMs: cfg.pollIntervalMs,
      pollerConfig: cfg.pollerConfig ?? {
        host: process.env.EMAIL_HOST,
        port: process.env.EMAIL_PORT ? Number(process.env.EMAIL_PORT) : undefined,
        user: process.env.EMAIL_USER,
        password: process.env.EMAIL_PASSWORD,
      },
    });
  },
});

export const CHANNEL_LEAF_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  webAdapterBrick,
  webhookAdapterBrick,
  slackAdapterBrick,
  teamsAdapterBrick,
  telegramAdapterBrick,
  discordAdapterBrick,
  whatsappAdapterBrick,
  emailAdapterBrick,
];
