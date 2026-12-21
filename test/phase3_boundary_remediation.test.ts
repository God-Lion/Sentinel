import { describe, it, expect } from 'vitest';
import { findDirectFetchCalls } from '../scripts/boundary_check.mjs';

describe('Phase 3: AST-based fetch boundary guard', () => {
  it('detects bare fetch(), multiline fetch(), and globalThis/window/self.fetch()', () => {
    const code = `
      // fetch('ignored-in-comment')
      const str = "fetch('ignored-in-string')";
      const ok = client.fetch('https://ok.example');
      const a = fetch('https://direct.example');
      const b = globalThis.fetch(
        'https://multiline.example'
      );
      const c = window.fetch('https://win.example');
      const d = self.fetch('https://self.example');
    `;
    const hits = findDirectFetchCalls(code);
    expect(hits).toHaveLength(4);
    expect(hits).toEqual([5, 6, 9, 10]);
  });
});
