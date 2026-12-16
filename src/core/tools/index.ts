/**
 * @license
 * Copyright 2026 Agent Pipeline
 * SPDX-License-Identifier: Apache-2.0
 *
 * Tools Subsystem Barrel Exports:
 * - Canonical Workspace Path Security & Symlink Containment
 * - Zero Standing Privilege (ZSP) Continuous Verification & JIT Credentials
 * - Secret Scanning & CWE-532 Inspection
 */

export * from './pathSecurity.js';
export * from './zsp_validator.js';
export * from './secret_scan.js';

// Live Playwright Browser Automation Agent
export * from './browser/index.js';

// Peer Delegation Tools
export {
  createPeerDelegateTool,
  createPeerAskTool,
  createPeerShareFindingTool,
} from '../delegation/index.js';

// Local SLM Metacognitive Escalation Tool
export * from './escalation.js';

