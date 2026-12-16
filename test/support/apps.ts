/**
 * The applications the suites run against, loaded the way the server loads them: from the profiles on disk
 * (`src/profiles/godlion`, `src/profiles/serafort`). Nothing here is application code; it only names what a profile exposes.
 */
import { join } from 'node:path';
import { loadApplication } from '../../src/core/apps.js';
import { readPresetsFile } from '../../src/core/app/profile.js';
import type { Initiative } from '../../src/core/app/schemas.js';

export * from '../../src/core/app/schemas.js';
export type DevlopementInitiative = Initiative;

export const godlion = await loadApplication('godlion');
export const serafort = await loadApplication('serafort');

// godlion, the default application
export const { resolveExecutionPlan, isReadOnlyQuestion, executeInitiative } = godlion;
export const createInitiativeService = godlion.createInitiativeService;
export const defaultHost = godlion.host;
export const { AGENTS_DIR, WORKFLOWS_DIR, NODE_PACKS_DIR } = godlion.assets;
export const DevlopementExecutionResultSchema = godlion.schemas.ExecutionResultSchema;
export const UxUiDesignDeliverableSchema = godlion.schemas.UxUiDesignDeliverableSchema;

/** Reads a presets file; by default godlion's. */
export const loadPresets = (file: string = join(AGENTS_DIR, '..', 'presets.json')) => readPresetsFile(file);

// Nodes declared in src/profiles/godlion/nodes/app.yaml
const node = (name: string) => godlion.pack.node(name);
export const executiveOrchestrator = node('ExecutiveOrchestrator');
export const DevlopementWorkflow = node('DevlopementMatrixWorkflow');
export const humanCoCeoApprovalGate = serafort.pack.node('humanCoCeoApprovalGate');
export const workspaceInquiryNode = node('WorkspaceInquiryNode');
export const productManagementNode = node('ProductManagementNode');
export const leadArchitectNode = node('LeadArchitectNode');
export const softwareEngineerNode = node('SoftwareEngineerNode');
export const uxUiDesignNode = node('UxUiDesignNode');
export const devOpsNode = node('DevOpsNode');
export const qualityGateNode = node('QualityGateNode');
export const ctoExecutionNode = node('CtoExecutionNode');
