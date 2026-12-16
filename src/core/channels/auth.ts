/**
 * Per-channel credential vault and environment loader.
 *
 * Reads environment variables for chat platforms (Telegram, Slack, Discord, WhatsApp, generic Webhook)
 * and speech-to-text providers (Whisper). Validates and normalises them into `GatewayConfig`.
 */
import type { ChannelCredentials, ChannelId, GatewayConfig } from './types.js';

export function parseChannelCredentials(env: NodeJS.ProcessEnv = process.env): Map<ChannelId, ChannelCredentials> {
  const creds = new Map<ChannelId, ChannelCredentials>();

  // Telegram Bot API
  const tgToken = env.TELEGRAM_BOT_TOKEN?.trim();
  if (tgToken) {
    creds.set('telegram', {
      channel: 'telegram',
      token: tgToken,
      secret: env.TELEGRAM_WEBHOOK_SECRET?.trim(),
      extra: {
        chatId: env.TELEGRAM_ALERT_CHAT_ID?.trim() ?? '',
      },
    });
  }

  // Slack Events API + Socket Mode
  const slackToken = env.SLACK_BOT_TOKEN?.trim();
  if (slackToken) {
    creds.set('slack', {
      channel: 'slack',
      token: slackToken,
      secret: env.SLACK_SIGNING_SECRET?.trim(),
      extra: {
        appToken: env.SLACK_APP_TOKEN?.trim() ?? '',
        channelId: env.SLACK_ALERT_CHANNEL_ID?.trim() ?? '',
      },
    });
  }

  // Discord Gateway
  const discordToken = env.DISCORD_BOT_TOKEN?.trim();
  if (discordToken) {
    creds.set('discord', {
      channel: 'discord',
      token: discordToken,
      secret: env.DISCORD_PUBLIC_KEY?.trim(),
      extra: {
        channelId: env.DISCORD_ALERT_CHANNEL_ID?.trim() ?? '',
      },
    });
  }

  // WhatsApp Cloud API
  const waToken = env.WHATSAPP_TOKEN?.trim();
  if (waToken) {
    creds.set('whatsapp', {
      channel: 'whatsapp',
      token: waToken,
      secret: env.WHATSAPP_VERIFY_TOKEN?.trim(),
      extra: {
        phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID?.trim() ?? '',
        toPhoneNumber: env.WHATSAPP_ALERT_PHONE_NUMBER?.trim() ?? '',
      },
    });
  }

  // Generic Inbound / Outbound Webhook
  const webhookSecret = env.CHANNELS_WEBHOOK_SECRET?.trim() ?? env.WEBHOOK_SECRET?.trim();
  const webhookCallback = env.CHANNELS_WEBHOOK_CALLBACK_URL?.trim();
  const webhookExplicit = env.CHANNELS_WEBHOOK_ENABLED === '1' || env.CHANNELS_WEBHOOK_ENABLED === 'true';
  if (webhookSecret || webhookCallback || webhookExplicit) {
    creds.set('webhook', {
      channel: 'webhook',
      secret: webhookSecret,
      extra: {
        callbackUrl: webhookCallback ?? '',
      },
    });
  }

  return creds;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const credentials = parseChannelCredentials(env);
  const enabled = Array.from(credentials.keys());

  return {
    enabled,
    credentials,
    whisperBaseUrl: env.WHISPER_BASE_URL?.trim() || env.OPENAI_BASE_URL?.trim(),
    whisperApiKey: env.WHISPER_API_KEY?.trim() || env.OPENAI_API_KEY?.trim(),
    whisperModel: env.WHISPER_MODEL?.trim() || 'whisper-1',
    defaultApp: env.PIPELINE_DEFAULT_APP?.trim() || 'assistant',
  };
}
