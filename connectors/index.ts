/**
 * External Connectors & Marketplace Entry Point
 *
 * All connectors live here as mountable Lego modules outside `src/core/`.
 * Use `ConnectorMarketplace` to discover, search, install, uninstall, mount, and unmount
 * connectors on demand without adding any domain coupling to Sentinel core.
 */
export * from './sdk/index.js';
export * from './marketplace/index.js';
