/**
 * Type definitions for the modular, pluggable server route subsystem.
 * This allows agents and plugins to define new HTTP routes with full context.
 */
import type * as http from 'node:http';
import type { AppDirectory, HostedApp } from '../app_directory.js';
import type { ServerServices } from '../index.js';

export interface ServerRouteContext {
  services: ServerServices;
  directory: AppDirectory;
  pick: (initiativeId?: string) => HostedApp;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  sendJsonUnredacted: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<any>;
  url: URL;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: Record<string, string>;
}

export type RouteHandler = (ctx: ServerRouteContext) => Promise<void | boolean> | void | boolean;

export interface ServerRoute {
  name: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'ALL';
  /** Path pattern e.g. "/api/v2/metrics" or "/api/v2/items/:id" or a RegExp */
  path: string | RegExp;
  description?: string;
  handler: RouteHandler;
}
