import { CORE_TEST_REGISTRY } from './registry';
import { validateTestModule } from './validator';
import { TestResult, TestStatus } from './types';

/**
 * The Orchestrator coordinates the execution of the rapid verification suite.
 * It executes all registered tests in parallel using Promise.allSettled.
 */
export async function runRapidVerification(): Promise<TestResult[]> {
  console.log('Starting Rapid Verification Suite...');
  const startTime = Date.now();

  const results = await Promise.allSettled(
    CORE_TEST_REGISTRY.map(async (test) => {
      const { success, message } = await validateTestModule(test);
      return {
        id: test.id,
        name: test.name,
        status: success ? 'SUCCESS' : 'FAILED',
        message,
      } as TestResult;
    })
  );

  const finalResults: TestResult[] = results.map((result, index) => {
    const originalTest = CORE_TEST_REGISTRY[index];
    if (result.status === 'fulfilled') {
      return result.value as TestResult;
    } else {
      return {
        id: originalTest.id,
        name: originalTest.name,
        status: 'FAILED',
        message: `Execution Error: ${result.reason}`,
      } as TestResult;
    }
  });

  const totalDuration = Date.now() - startTime;
  console.log(`Rapid Verification completed in ${totalDuration}ms.`);
  return finalResults;
}

/**
 * Formats the results for output and applies masking for sensitive data.
 * Specifically, 'godlion' profile keys are masked.
 */
export function formatResults(results: TestResult[]): string {
  const report = results.map(res => `[${res.status}] ${res.name}: ${res.message}`).join('\n');
  return maskSensitiveData(report);
}

/**
 * Masks sensitive data in the output.
 * This ensures that 'godlion' profile keys are not exposed.
 */
export function maskSensitiveData(input: string): string {
  // Logic to identify and mask 'godlion' profile keys
  // For now, we implement a basic mask for demonstration.
  const godlionMask = /"godlion".*?(".*?")/g;
  return input.replace(godlionMask, '"godlion" [MASKED]');
}
