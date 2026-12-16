import { z } from 'zod';

/** A Zero Standing Privilege session: short-lived, scoped, revocable elevated access for one task. */
export interface ZspSession {
  sessionId: string;
  userId: string;
  taskId: string;
  scopes: string[];
  expiresAt: number;
  revoked: boolean;
  createdAt?: number;
}

export const ZspSessionSchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  taskId: z.string(),
  scopes: z.array(z.string()),
  expiresAt: z.number(),
  revoked: z.boolean(),
  createdAt: z.number().optional(),
});
