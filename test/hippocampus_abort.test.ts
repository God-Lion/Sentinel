import { describe, expect, it, vi, afterEach } from 'vitest';
import { mnemoryClient } from '../src/core/memory/mnemory/client.js';
import { isAbortError, linkAbortSignal, throwIfAborted } from '../src/core/memory/mnemory/abort.js';
import { HippocampusService } from '../src/core/memory/hippocampus.js';

describe('mnemory abort helpers', () => {
  it('throwIfAborted throws immediately for an aborted signal', () => {
    const controller = new AbortController();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    expect(() => throwIfAborted(controller.signal)).toThrow();
  });

  it('isAbortError recognizes AbortError, TimeoutError, and aborted signals', () => {
    expect(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe(true);
    expect(isAbortError(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe(true);
    expect(isAbortError(new Error('other'))).toBe(false);

    const aborted = new AbortController();
    aborted.abort();
    expect(isAbortError(new Error('other'), aborted.signal)).toBe(true);
  });

  it('linkAbortSignal propagates caller abort and cleans up timeout', () => {
    const caller = new AbortController();
    const linked = linkAbortSignal(caller.signal, 5_000);
    expect(linked.signal?.aborted).toBe(false);
    caller.abort(new Error('caller cancelled'));
    expect(linked.signal?.aborted).toBe(true);
    linked.cleanup();
  });
});

describe('mnemoryClient AbortSignal propagation', () => {
  it('rejects immediately when passed a pre-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort(Object.assign(new Error('pre-aborted'), { name: 'AbortError' }));

    await expect(mnemoryClient.getArtifact('art-missing', { signal: controller.signal })).rejects.toThrow();
    await expect(mnemoryClient.listArtifacts({ search: 'foo', signal: controller.signal })).rejects.toThrow();
    await expect(mnemoryClient.recall({ query: 'foo', limit: 5 }, { signal: controller.signal })).rejects.toThrow();
  });
});

describe('HippocampusService AbortSignal propagation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards AbortSignal to recall and listArtifacts and fires abort on timeout', async () => {
    let recallSignal: AbortSignal | undefined;
    let recallAborted = false;
    let listSignal: AbortSignal | undefined;

    vi.spyOn(mnemoryClient, 'recall').mockImplementation((_q, opts) => {
      recallSignal = opts?.signal;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          'abort',
          () => {
            recallAborted = true;
            reject(opts.signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
          },
          { once: true }
        );
      });
    });

    vi.spyOn(mnemoryClient, 'listArtifacts').mockImplementation(async (filter) => {
      listSignal = filter?.signal;
      return [];
    });

    const service = new HippocampusService();
    const ctx = await service.assembleContext({
      text: 'slow abort propagation check',
      lobes: ['memories', 'artifacts'],
      timeoutMs: 60,
    });

    expect(recallSignal).toBeDefined();
    expect(recallAborted).toBe(true);
    expect(listSignal).toBeDefined();
    expect(ctx.degraded).toContain('memories');
  });
});
