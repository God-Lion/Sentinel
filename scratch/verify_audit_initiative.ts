import { evaluateModelTier } from '../src/core/pipelines/router.js';
import { resolveProvider, resolveModel, modelNameOf } from '../src/core/config/env.js';
import { listAppTools } from '../src/core/app/agent_setup.js';
import { turnTimeoutMs } from '../src/core/server/agent_runner.js';
import Database from 'better-sqlite3';

console.log('=== Verifying 3-Tier Hybrid Routing Implementation ===\n');

// 1. Verify Tools Registration
const tools = listAppTools();
const hasEscalateTool = tools.some(t => t.name === 'escalate_to_frontier');
console.log(`1. escalate_to_frontier tool registered in APP_TOOLS: ${hasEscalateTool ? '✔ PASS' : '❌ FAIL'}`);
if (!hasEscalateTool) {
  process.exit(1);
}

// 2. Verify Task Evaluation for TASK-MUUG24PHD06E
const db = new Database('db/board.db', { readonly: true });
const task = db.prepare('SELECT * FROM board_tasks WHERE id = ?').get('TASK-MUUG24PHD06E') as any;
db.close();

console.log(`2. Retrieved task from board.db: ${task?.id} - "${task?.title?.slice(0, 50)}..."`);
const decisionWithoutArchetype = evaluateModelTier({
  title: task.title,
  description: task.description,
});
console.log('   Pre-flight decision on task text:', decisionWithoutArchetype);
console.log(`   Text check: ${decisionWithoutArchetype.tier === 'frontier' && decisionWithoutArchetype.provider === 'gemini' ? '✔ PASS' : '❌ FAIL'}`);

const decisionWithArchetype = evaluateModelTier({
  archetype: 'SECURITY_AUDIT',
  title: task.title,
  description: task.description,
});
console.log('   Pre-flight decision with SECURITY_AUDIT:', decisionWithArchetype);
console.log(`   Archetype check: ${decisionWithArchetype.tier === 'frontier' && decisionWithArchetype.provider === 'gemini' ? '✔ PASS' : '❌ FAIL'}`);

// 3. Verify Role Overrides & Normalization
console.log('\n3. Verifying Per-Role Overrides:');
console.log(`   CoordinatorAgent: ${resolveProvider('CoordinatorAgent')} (${modelNameOf(resolveProvider('CoordinatorAgent'))})`);
console.log(`   SystemArchitectAgent: ${resolveProvider('SystemArchitectAgent')} (${modelNameOf(resolveProvider('SystemArchitectAgent'))})`);
console.log(`   SelfCriticAgent: ${resolveProvider('SelfCriticAgent')} (${modelNameOf(resolveProvider('SelfCriticAgent'))})`);
console.log(`   LeadArchitectAgent: ${resolveProvider('LeadArchitectAgent')} (${modelNameOf(resolveProvider('LeadArchitectAgent'))})`);
console.log(`   CisoAgent: ${resolveProvider('CisoAgent')} (${modelNameOf(resolveProvider('CisoAgent'))})`);

const allRolesGemini = [
  'CoordinatorAgent',
  'SystemArchitectAgent',
  'SelfCriticAgent',
  'LeadArchitectAgent',
  'CisoAgent'
].every(role => resolveProvider(role) === 'gemini');
console.log(`   All critical roles route to Gemini: ${allRolesGemini ? '✔ PASS' : '❌ FAIL'}`);

// 4. Verify Local Timeout Clamping
const mockLocalAgent = { tools: [], model: { provider: 'local' } };
const mockFrontierAgent = { tools: [], model: 'gemini-3.8-flash' };
const localTimeout = turnTimeoutMs(mockLocalAgent as any);
const frontierTimeout = turnTimeoutMs(mockFrontierAgent as any);
console.log(`\n4. Turn Timeouts:`);
console.log(`   Local SLM timeout: ${localTimeout}ms (Target: 20000ms) - ${localTimeout === 20000 ? '✔ PASS' : '❌ FAIL'}`);
console.log(`   Frontier model timeout: ${frontierTimeout}ms (Target: 180000ms or default) - ${frontierTimeout >= 180000 ? '✔ PASS' : '❌ FAIL'}`);

// 5. Verify LLM_PROVIDER_OVERRIDE Behavior
console.log(`\n5. Verifying Scope Override:`);
process.env.LLM_PROVIDER_OVERRIDE = 'gemini';
console.log(`   Generic unassigned agent with override: ${resolveProvider('GenericAgent')} - ${resolveProvider('GenericAgent') === 'gemini' ? '✔ PASS' : '❌ FAIL'}`);
delete process.env.LLM_PROVIDER_OVERRIDE;

console.log('\n=== All Verification Checks Complete ===');
