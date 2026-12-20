export type TestStatus = 'PENDING' | 'RUNNING' | 'SUCCESS' | 'FAILED' | 'SKIPPED';

export interface TestResult {
  id: string;
  name: string;
  status: TestStatus;
  message?: string;
  error?: string;
  duration?: number;
}

export interface TestModule {
  id: string;
  name: string;
  description: string;
  testFunc: () => Promise<void>;
}
