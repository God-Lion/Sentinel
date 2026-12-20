/**
 * The Validator module handles the execution logic for test modules.
 * It ensures that individual test failures are caught and reported
 * without interrupting the overall execution flow.
 */
import { TestModule } from './types';

export async function validateTestModule(testModule: TestModule): Promise<{ success: boolean; message: string }> {
  const startTime = Date.now();
  try {
    await testModule.testFunc();
    return {
      success: true,
      message: `Passed: ${testModule.name}`,
    };
  } catch (error: any) {
    return {
      success: false,
      message: `Failed: ${testModule.name} - ${error.message || 'Unknown error'}`,
    };
  } finally {
    const duration = Date.now() - startTime;
    // Duration logic can be added here if needed for reporting
  }
}
