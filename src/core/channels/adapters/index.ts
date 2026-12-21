/**
 * Channel adapters registry and factory.
 */
import type { ChannelAdapter, GatewayConfig } from '../types.js';
import { TelegramAdapter } from './telegram.js';
import { WebhookAdapter } from './webhook.js';
import { SlackAdapter } from './slack.js';
import { TeamsAdapter } from './teams.js';
import { WebAdapter } from './web.js';
import { DiscordAdapter } from './discord.js';
import { WhatsAppAdapter } from './whatsapp.js';
import { EmailAdapter } from './email.js';

export * from './telegram.js';
export * from './webhook.js';
export * from './slack.js';
export * from './teams.js';
export * from './web.js';
export * from './discord.js';
export * from './whatsapp.js';
export * from './email.js';

export function createAdapters(config: GatewayConfig): ChannelAdapter[] {
  const adapters: ChannelAdapter[] = [];

  // In-process WebAdapter is always instantiated unless PIPELINE_CHANNELS='off'
  adapters.push(new WebAdapter());

  for (const channelId of config.enabled) {
    const creds = config.credentials.get(channelId);
    if (!creds) continue;

    switch (channelId) {
      case 'telegram':
        if (creds.token) {
          adapters.push(
            new TelegramAdapter({
              token: creds.token,
              webhookSecret: creds.secret,
              alertChatId: creds.extra.chatId,
            })
          );
        }
        break;

      case 'slack':
        adapters.push(
          new SlackAdapter({
            botToken: creds.token,
            signingSecret: creds.secret,
            webhookUrl: creds.extra.webhookUrl,
          })
        );
        break;

      case 'teams':
        adapters.push(
          new TeamsAdapter({
            webhookUrl: creds.extra.webhookUrl,
            appId: creds.extra.appId,
            appPassword: creds.secret,
          })
        );
        break;

      case 'discord':
        adapters.push(
          new DiscordAdapter({
            botToken: creds.token,
            publicKeyHex: creds.secret,
            alertChannelId: creds.extra.channelId,
          })
        );
        break;

      case 'whatsapp':
        adapters.push(
          new WhatsAppAdapter({
            accessToken: creds.token,
            phoneNumberId: creds.extra.phoneNumberId,
            verifyToken: creds.secret,
            defaultToPhone: creds.extra.toPhoneNumber,
          })
        );
        break;

      case 'webhook':
        adapters.push(
          new WebhookAdapter({
            secret: creds.secret,
            callbackUrl: creds.extra.callbackUrl,
          })
        );
        break;

      case 'email':
        adapters.push(
          new EmailAdapter({
            fromAddress: creds.extra.fromAddress ?? creds.extra.user,
            fromName: creds.extra.fromName,
            allowedSenders: creds.extra.allowedSenders
              ? creds.extra.allowedSenders.split(',').map((s) => s.trim()).filter(Boolean)
              : undefined,
            pollerConfig: {
              host: creds.extra.host,
              port: creds.extra.port ? Number(creds.extra.port) : undefined,
              user: creds.extra.user,
              password: creds.secret ?? creds.token,
            },
          })
        );
        break;

      default:
        break;
    }
  }

  return adapters;
}

