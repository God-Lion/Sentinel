import { runRapidVerification, formatResults } from './orchestrator';

/**
 * Entry point for the rapid verification suite.
 * Executes the suite and prints the formatted (and masked) results to the console.
 */
async function main() {
  try {
    const results = await runRapidVerification();
    const report = formatResults(results);
    console.log('--- Final Report ---');
    console.log(report);
  } catch (error) {
    console.error('An error occurred during rapid verification:', error);
    process.exit(1);
  }
}

main();
