/**
 * Central registry and dispatcher for pluggable HTTP server routes.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ServerRoute, ServerRouteContext } from './registry.js';

export * from './registry.js';

const customRoutes: ServerRoute[] = [];

/** Registers a custom HTTP route handler. */
export function registerServerRoute(route: ServerRoute): void {
  const existingIdx = customRoutes.findIndex((r) => r.name === route.name || (r.method === route.method && String(r.path) === String(route.path)));
  if (existingIdx >= 0) {
    customRoutes[existingIdx] = route;
  } else {
    customRoutes.push(route);
  }
}

/** Returns all currently registered server routes. */
export function getRegisteredRoutes(): ReadonlyArray<ServerRoute> {
  return customRoutes;
}

/** Clears all registered custom routes (primarily used in tests). */
export function clearCustomRoutes(): void {
  customRoutes.length = 0;
}

/**
 * Matches a request against registered custom routes and executes the matching handler.
 * Returns true if a custom route matched and handled the request, false otherwise.
 */
export async function dispatchCustomRoute(
  req: ServerRouteContext['req'],
  res: ServerRouteContext['res'],
  baseCtx: Omit<ServerRouteContext, 'params'>
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = baseCtx.url.pathname;

  for (const r of customRoutes) {
    if (r.method !== 'ALL' && r.method !== method) continue;

    let match = false;
    const params: Record<string, string> = {};

    if (typeof r.path === 'string') {
      if (r.path.includes(':')) {
        const patternParts = r.path.split('/').filter(Boolean);
        const pathParts = pathname.split('/').filter(Boolean);
        if (patternParts.length === pathParts.length) {
          match = true;
          for (let i = 0; i < patternParts.length; i++) {
            if (patternParts[i].startsWith(':')) {
              params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
            } else if (patternParts[i] !== pathParts[i]) {
              match = false;
              break;
            }
          }
        }
      } else {
        match = r.path === pathname;
      }
    } else if (r.path instanceof RegExp) {
      const regMatch = r.path.exec(pathname);
      if (regMatch) {
        match = true;
        if (regMatch.groups) {
          Object.assign(params, regMatch.groups);
        }
      }
    }

    if (match) {
      const ctx: ServerRouteContext = { ...baseCtx, params };
      const handled = await r.handler(ctx);
      return handled !== false;
    }
  }

  return false;
}

/**
 * Scans a directory for route definition modules and dynamically registers them.
 */
export async function loadCustomRoutes(routesDir: string): Promise<number> {
  if (!existsSync(routesDir)) return 0;
  let loaded = 0;
  try {
    const entries = readdirSync(routesDir);
    for (const entry of entries) {
      if (entry === 'index.ts' || entry === 'index.js' || entry === 'registry.ts' || entry === 'registry.js' || entry.endsWith('.test.ts') || entry.endsWith('.d.ts')) {
        continue;
      }
      if (entry.endsWith('.ts') || entry.endsWith('.js') || entry.endsWith('.mjs')) {
        const filePath = join(routesDir, entry);
        const fileUrl = pathToFileURL(filePath).href;
        try {
          const mod = await import(fileUrl);
          if (mod.route && typeof mod.route === 'object') {
            registerServerRoute(mod.route);
            loaded++;
          } else if (Array.isArray(mod.routes)) {
            for (const r of mod.routes) {
              registerServerRoute(r);
              loaded++;
            }
          }
        } catch (loadErr) {
          console.error(`[ServerRoutes] Failed to dynamically import ${filePath}:`, loadErr);
        }
      }
    }
  } catch (err) {
    console.error(`[ServerRoutes] Error scanning ${routesDir}:`, err);
  }
  return loaded;
}
