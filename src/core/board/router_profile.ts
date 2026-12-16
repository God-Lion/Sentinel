/**
 * The profile that is the owner's personal assistant (Seraph): the one they chat with, which routes work to the specialist profiles.
 * Its board is the whole system's, and a task made on it is placed on the specialist it belongs to (`PIPELINE_ROUTER_PROFILE`, default `assistant`).
 */
export const routerProfile = (env: NodeJS.ProcessEnv = process.env): string => env.PIPELINE_ROUTER_PROFILE?.trim() || 'assistant';
