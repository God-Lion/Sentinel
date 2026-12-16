import { describe, expect, it } from 'vitest';
import { ApplyQueue } from '../src/core/improvement/service.js';

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('ApplyQueue: quality-gated applies take turns', () => {
  it('starts the next task only after the previous one has finished', async () => {
    const queue = new ApplyQueue();
    const log: string[] = [];
    const task = (name: string, ms: number) => async () => {
      log.push(`${name} start`);
      await pause(ms);
      log.push(`${name} end`);
      return name;
    };

    // The slow one is first in line: a task that did not wait would finish before it
    const results = await Promise.all([queue.run(task('a', 40)), queue.run(task('b', 5)), queue.run(task('c', 1))]);

    expect(results).toEqual(['a', 'b', 'c']);
    expect(log).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
  });

  it('runs the next task after one that failed, and still reports the failure to its own caller', async () => {
    const queue = new ApplyQueue();
    const failing = queue.run(async () => {
      await pause(5);
      throw new Error('quality gate failed');
    });
    const after = queue.run(async () => 'ran');

    await expect(failing).rejects.toThrow('quality gate failed');
    await expect(after).resolves.toBe('ran');
  });

  it('is idle again once everything has finished', async () => {
    const queue = new ApplyQueue();
    await queue.run(async () => 1);
    const started = Date.now();
    await expect(queue.run(async () => 2)).resolves.toBe(2);
    expect(Date.now() - started).toBeLessThan(50);
  });
});
