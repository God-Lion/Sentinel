/**
 * Composio OAuth2 account connection & authentication manager.
 */
import type { ComposioClient } from './client.js';

export interface AppConnectionInfo {
  connected: boolean;
  appName: string;
  accountId?: string;
  updatedAt?: string;
}

export class ComposioAuthManager {
  private readonly client: ComposioClient;

  constructor(client: ComposioClient) {
    this.client = client;
  }

  /**
   * Checks whether a given SaaS application is authenticated for an entity.
   */
  async isAppConnected(appName: string, entityId?: string): Promise<boolean> {
    const accounts = await this.client.getConnectedAccounts(entityId);
    const target = appName.toLowerCase().replace(/[^a-z0-9]/g, '');
    return accounts.some((a) => a.appName.toLowerCase().replace(/[^a-z0-9]/g, '') === target && a.status === 'ACTIVE');
  }

  /**
   * Alias for isAppConnected.
   */
  async checkConnection(appName: string, entityId?: string): Promise<boolean> {
    return this.isAppConnected(appName, entityId);
  }

  /**
   * Initiates an OAuth2 connection flow and returns connection id and URL.
   */
  async initiateOAuth(
    appName: string,
    redirectUrl?: string,
    entityId?: string
  ): Promise<{ connectionId: string; redirectUrl: string }> {
    const url = await this.getConnectUrl(appName, entityId, redirectUrl);
    return {
      connectionId: `conn_${appName}_${Date.now()}`,
      redirectUrl: url,
    };
  }

  /**
   * Waits for a connection to reach ACTIVE status, polling up to timeoutMs.
   */
  async waitForConnection(
    accountIdOrApp: string,
    timeoutMs: number = 30000,
    pollIntervalMs: number = 2000
  ): Promise<boolean> {
    const start = Date.now();
    const norm = accountIdOrApp.toLowerCase().replace(/[^a-z0-9]/g, '');
    while (Date.now() - start < timeoutMs) {
      const accounts = await this.client.getConnectedAccounts();
      const match = accounts.find((a) => {
        const idMatch = a.id === accountIdOrApp;
        const appMatch = a.appName.toLowerCase().replace(/[^a-z0-9]/g, '') === norm;
        return (idMatch || appMatch) && a.status === 'ACTIVE';
      });
      if (match) return true;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    return false;
  }

  /**
   * Returns a map of SaaS application names to their connection status.
   */
  async getConnectionStatus(entityId?: string): Promise<Record<string, AppConnectionInfo>> {
    const accounts = await this.client.getConnectedAccounts(entityId);
    const statusMap: Record<string, AppConnectionInfo> = {};

    for (const acc of accounts) {
      statusMap[acc.appName.toLowerCase()] = {
        connected: acc.status === 'ACTIVE',
        appName: acc.appName,
        accountId: acc.id,
        updatedAt: acc.updatedAt,
      };
    }

    return statusMap;
  }

  /**
   * Gets the OAuth2 redirect URL to connect a new SaaS account.
   */
  async getConnectUrl(appName: string, entityId?: string, redirectUrl?: string): Promise<string> {
    const result = await this.client.initiateConnection(appName, entityId, redirectUrl);
    return result.connectionUrl;
  }
}

