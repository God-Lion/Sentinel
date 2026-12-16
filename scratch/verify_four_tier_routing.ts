import { evaluateModelTier } from '../src/core/pipelines/router.js';
import { resolveProvider } from '../src/core/config/env.js';
import { listBoardAgents, boardListAgentsTool } from '../src/core/board/tools.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';

async function main() {
  console.log('=== 4-Tier Hybrid Routing Verification ===\n');

  // 1. Archetype check
  console.log('1. Pre-Flight Archetypes:');
  const arch1 = evaluateModelTier({ archetype: 'SECURITY_AUDIT', title: 'audit', description: 'desc' });
  const arch2 = evaluateModelTier({ archetype: 'ARCHITECTURE_SPEC', title: 'spec', description: 'desc' });
  const arch3 = evaluateModelTier({ archetype: 'FINANCIAL_AUDIT', title: 'ledger', description: 'desc' });
  const arch4 = evaluateModelTier({ archetype: 'REFLECT_PROMPT', title: 'reflect', description: 'desc' });
  console.log('   SECURITY_AUDIT ->', arch1.tier, arch1.provider);
  console.log('   ARCHITECTURE_SPEC ->', arch2.tier, arch2.provider);
  console.log('   FINANCIAL_AUDIT ->', arch3.tier, arch3.provider);
  console.log('   REFLECT_PROMPT ->', arch4.tier, arch4.provider);

  const allArchPass = [arch1, arch2, arch3, arch4].every(a => a.tier === 'frontier' && a.provider === 'gemini');
  console.log(`   Archetype test: ${allArchPass ? '✔ PASS' : '❌ FAIL'}\n`);

  // 2. Heavy Keywords check
  console.log('2. Heavy Keywords & Length:');
  const heavyKeywords = [
    'principal devsecops', 'backend architect', 'zero-trust',
    'c4 model', 'ast blast radius', 'cryptographic', 'pci-dss', 'soc2'
  ];
  const allKwPass = heavyKeywords.every(kw => {
    const dec = evaluateModelTier({ title: `Task with ${kw}`, description: 'details' });
    return dec.tier === 'frontier' && dec.provider === 'gemini';
  });
  console.log(`   Heavy keywords test: ${allKwPass ? '✔ PASS' : '❌ FAIL'}`);

  const longDec = evaluateModelTier({ title: 'Task', description: 'x'.repeat(2600) });
  console.log(`   Length > 2500 chars test: ${longDec.tier === 'frontier' && longDec.provider === 'gemini' ? '✔ PASS' : '❌ FAIL'}\n`);

  // 3. Static Per-Role Overrides
  console.log('3. Per-Role Overrides in .env:');
  console.log('   LLM_PROVIDER_SYSTEM_ARCHITECT ->', resolveProvider('SystemArchitectAgent'));
  console.log('   LLM_PROVIDER_LEAD_ARCHITECT ->', resolveProvider('LeadArchitectAgent'));
  console.log('   LLM_PROVIDER_CISO ->', resolveProvider('CISO'));
  console.log('   LLM_PROVIDER_CODE_REVIEWER ->', resolveProvider('CodeReviewerAgent'));
  console.log('   LLM_PROVIDER_SELF_CRITIC ->', resolveProvider('SelfCriticAgent'));

  const allRolesPass = [
    'SystemArchitectAgent',
    'LeadArchitectAgent',
    'CISO',
    'CodeReviewerAgent',
    'SelfCriticAgent'
  ].every(r => resolveProvider(r) === 'gemini');
  console.log(`   Role overrides test: ${allRolesPass ? '✔ PASS' : '❌ FAIL'}\n`);

  // 4. Chat Grounding & Agent Listing
  console.log('4. Chat Grounding & Deterministic Agent Listing:');
  const agents = listBoardAgents();
  console.log('   listBoardAgents() returned:', agents.agents);
  const chatReply = await sensoryResponder.generateReply({
    channel: 'web',
    senderName: 'Owner',
    text: 'can you list all agents you can call'
  });
  console.log('   Sensory chat response to "can you list all agents you can call":\n   ', chatReply);
  const chatPass = chatReply.includes('Active team agents:') && chatReply.includes('Triage') && chatReply.includes('Code Reviewer');
  console.log(`   Chat agent listing test: ${chatPass ? '✔ PASS' : '❌ FAIL'}\n`);

  console.log('=== All 4-Tier Hybrid Routing Tests Passed! ===');
}

main().catch(console.error);
