/**
 * Authentication and identity resolution for mnemory-ts.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import fs from 'node:fs';
import type { ServerConfig } from './config.js';

export interface RequestContext {
  userId?: string | null;
  agentId?: string | null;
  ownerId?: string | null;
  timezone?: string | null;
  userBound?: boolean;
  authKind?: 'api_key' | 'jwt' | 'none';
  trustedEvidence?: boolean;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext {
  return requestContext.getStore() || {};
}

export function isSubAgent(agentId: string, sessionAgentId: string): boolean {
  return agentId.startsWith(sessionAgentId + ':');
}

export function resolveUserId(paramUserId?: string | null): string {
  const ctx = getRequestContext();
  if (ctx.userId) {
    return ctx.userId;
  }
  if (paramUserId && paramUserId.trim()) {
    return paramUserId.trim();
  }
  throw new Error(
    'user_id is required — configure via API key mapping (MCP_API_KEYS), ' +
      'X-User-Id header, or pass as tool parameter'
  );
}

export function resolveAgentId(paramAgentId?: string | null): string | null {
  const ctx = getRequestContext();
  const sessionAid = ctx.agentId;

  if (paramAgentId === 'self') {
    if (!sessionAid) {
      throw new Error("agent_id='self' requires X-Agent-Id header to be set");
    }
    return sessionAid;
  }

  if (!sessionAid) {
    return paramAgentId ?? null;
  }

  if (paramAgentId === undefined || paramAgentId === null) {
    return null;
  }

  if (paramAgentId === sessionAid) {
    return sessionAid;
  }

  if (isSubAgent(paramAgentId, sessionAid)) {
    return paramAgentId;
  }

  throw new Error(
    `Cannot use agent_id '${paramAgentId}' — session is bound to agent '${sessionAid}'`
  );
}

export function resolveAgentIdForCore(paramAgentId?: string | null): string | null {
  const ctx = getRequestContext();
  const sessionAid = ctx.agentId;

  if (paramAgentId === 'self') {
    if (!sessionAid) {
      throw new Error("agent_id='self' requires X-Agent-Id header to be set");
    }
    return sessionAid;
  }

  if (!sessionAid) {
    return paramAgentId ?? null;
  }

  if (!paramAgentId) {
    return sessionAid; // Auto-inject session agent
  }

  if (paramAgentId === sessionAid) {
    return sessionAid;
  }

  if (isSubAgent(paramAgentId, sessionAid)) {
    return paramAgentId;
  }

  throw new Error(
    `Cannot use agent_id '${paramAgentId}' — session is bound to agent '${sessionAid}'`
  );
}

export class AuthValidator {
  private config: ServerConfig;
  private jwks?: jwksClient.JwksClient;
  private jwtPublicKey?: string;

  constructor(config: ServerConfig) {
    this.config = config;

    if (config.jwks_url) {
      this.jwks = jwksClient({
        jwksUri: config.jwks_url,
        cache: true,
        rateLimit: true,
      });
    } else if (config.jwt_public_key && fs.existsSync(config.jwt_public_key)) {
      this.jwtPublicKey = fs.readFileSync(config.jwt_public_key, 'utf-8');
    }
  }

  async validateAuthHeader(
    authHeader?: string,
    headers: Record<string, string | undefined> = {}
  ): Promise<RequestContext> {
    const rawApiKey = headers['x-api-key'] || (authHeader?.startsWith('ApiKey ') ? authHeader.slice(7) : undefined);
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    const headerUserId = headers['x-user-id'];
    const headerAgentId = headers['x-agent-id'];
    const headerOwnerId = headers['x-agent-owner'];
    const timezone = headers['x-timezone'];

    // 1. JWT validation
    if (bearerToken && (this.jwks || this.jwtPublicKey)) {
      try {
        const decoded = await this.verifyJwt(bearerToken);
        const sub = decoded.sub as string;
        const agentId = (decoded.agent_id as string) || headerAgentId || null;
        const ownerId = (decoded.aow as string) || headerOwnerId || sub;

        return {
          userId: sub,
          agentId,
          ownerId,
          timezone,
          userBound: true,
          authKind: 'jwt',
        };
      } catch (err: any) {
        throw new Error(`Invalid JWT: ${err.message}`);
      }
    }

    // 2. API Key validation
    const apiKey = rawApiKey || bearerToken;
    if (this.config.api_key || Object.keys(this.config.api_keys).length > 0) {
      if (!apiKey) {
        throw new Error('Authentication required');
      }

      // Check multi-key dictionary
      if (Object.keys(this.config.api_keys).length > 0) {
        const boundUser = this.config.api_keys[apiKey];
        if (boundUser !== undefined) {
          if (boundUser !== '*') {
            return {
              userId: boundUser,
              agentId: headerAgentId || null,
              ownerId: headerOwnerId || boundUser,
              timezone,
              userBound: true,
              authKind: 'api_key',
            };
          } else {
            return {
              userId: headerUserId || null,
              agentId: headerAgentId || null,
              ownerId: headerOwnerId || headerUserId || null,
              timezone,
              userBound: false,
              authKind: 'api_key',
            };
          }
        }
      }

      // Check single API key
      if (this.config.api_key && apiKey === this.config.api_key) {
        return {
          userId: headerUserId || null,
          agentId: headerAgentId || null,
          ownerId: headerOwnerId || headerUserId || null,
          timezone,
          userBound: false,
          authKind: 'api_key',
        };
      }

      throw new Error('Invalid API key');
    }

    // No auth configured — open access
    return {
      userId: headerUserId || null,
      agentId: headerAgentId || null,
      ownerId: headerOwnerId || headerUserId || null,
      timezone,
      userBound: false,
      authKind: 'none',
    };
  }

  private async verifyJwt(token: string): Promise<jwt.JwtPayload> {
    if (this.jwtPublicKey) {
      return jwt.verify(token, this.jwtPublicKey, { algorithms: ['ES256', 'RS256'] }) as jwt.JwtPayload;
    }

    if (this.jwks) {
      const decodedUnverified = jwt.decode(token, { complete: true });
      const kid = decodedUnverified?.header?.kid;
      const key = await this.jwks.getSigningKey(kid);
      const publicKey = key.getPublicKey();
      return jwt.verify(token, publicKey, { algorithms: ['ES256', 'RS256'] }) as jwt.JwtPayload;
    }

    throw new Error('No JWT verifier configured');
  }
}
