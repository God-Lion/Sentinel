import { apiJson } from './apiClient.js';

export interface ChannelInfo {
  id: string;
  name: string;
  connected: boolean;
}

export interface ChannelOverview {
  channelsCount: number;
  channels: ChannelInfo[];
  messageCount: number;
  lastActivityAt: number | null;
}

export const ChannelsApi = {
  /** Retrieves Channel Gateway connection and webhook overview */
  async getOverview(): Promise<ChannelOverview | null> {
    try {
      // the server lists its adapters; the count is derived here
      const raw = await apiJson<{ adapters?: ChannelInfo[]; messageCount?: number; lastActivityAt?: number | null }>('/channels', undefined, 'GET');
      const channels = raw.adapters ?? [];
      return { channels, channelsCount: channels.length, messageCount: raw.messageCount ?? 0, lastActivityAt: raw.lastActivityAt ?? null };
    } catch {
      return null;
    }
  },
};
