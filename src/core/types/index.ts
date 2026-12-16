/**
 * @license
 * Copyright 2026 Enterprise Agent Pipeline Architecture
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';

/** State scope prefixes defined by ADK 2.0 */
export const STATE_PREFIX = {
  TEMP: 'temp:',
  USER: 'user:',
  APP: 'app:',
} as const;

/** Multi-tenant request boundary context */
export interface TenantContext {
  tenantId: string;
  actorId: string;
  roles: string[];
  correlationId: string;
}

/** CWE-532 sanitization contract for redacted output */
export interface SanitizedLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'audit';
  tenantId?: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export * from './mcp.js';
