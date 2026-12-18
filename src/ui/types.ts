import React from 'react';

export enum RouteLayoutEnum {
  PUBLIC = 'public',
  VERTICAL = 'vertical',
  HORIZONTAL = 'horizontal',
  NO_LAYOUT = 'noLayout',
  ADMIN = 'admin',
  NONE = 'none',
}

export type ModuleRouteLayout = RouteLayoutEnum | `${RouteLayoutEnum}`;

export interface ModuleRouteConfig {
  path: string;
  element: React.ReactNode;
  layout?: ModuleRouteLayout;
  label?: string;
  id?: string;
  icon?: string | React.ReactNode;
  section?: string;
  /** One line on what the page is for. Feeds the command-palette entry derived from this route. */
  description?: string;
  roles?: string[];
  permissions?: string[];
  guestOnly?: boolean;
  order?: number;
}

export interface NavItemConfig {
  id: string;
  label: string;
  path?: string;
  icon?: string | React.ReactNode;
  section?: string;
  roles?: string[];
  permissions?: string[];
  guestOnly?: boolean;
  children?: NavItemConfig[];
  variant?: ('vertical' | 'admin' | 'horizontal' | 'all' | 'public')[];
  order?: number;
}

export interface SearchItemConfig {
  id: string;
  name: string;
  url: string;
  icon?: string | React.ReactNode;
  section?: string;
  shortcut?: string[];
  subtitle?: string;
}

export interface CAPModule {
  id: string;
  version: string;
  name?: string;
  description?: string;
  routes?: ModuleRouteConfig[];
  authRouteConfig?: ModuleRouteConfig[];
  storeReducers?: Record<string, any>;
  i18n?: Record<string, any>;
  plugins?: any[];
  navItems?: NavItemConfig[];
  searchItems?: SearchItemConfig[];
}

export type {
  GitHubAuthStatusResponse,
  GitHubDeviceStartResponse,
  GitHubDevicePollResponse,
} from '../core/server/github_auth_service.js';
