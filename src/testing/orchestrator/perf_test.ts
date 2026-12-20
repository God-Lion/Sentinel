import { runRapidVerification } from './orchestrator';

async function main() {
  const start = Date.now();
  const results = await runRapidVerification();
  const end = Date.now();
  console.log(`Execution time: ${end - start}ms`);
  console.log(JSON.stringify(results, null, 2));
}

main();
