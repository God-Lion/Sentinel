import { beforeEach, describe, expect, it } from 'vitest';
import { sameFolder, useSavedFoldersStore } from '../src/ui/hooks/useSavedFoldersStore.js';

describe('saved codebase folders', () => {
  beforeEach(() => useSavedFoldersStore.setState({ folders: [], last: null }));

  it('treats case and trailing separators as the same folder', () => {
    expect(sameFolder('C:\\Work\\App\\', 'c:\\work\\app')).toBe(true);
    expect(sameFolder('C:\\Work\\App', 'C:\\Work\\Other')).toBe(false);
  });

  it('saves each folder once and remembers the last one', () => {
    const { save } = useSavedFoldersStore.getState();
    save('C:\\Work\\App');
    save('C:\\Work\\Other');
    save('c:\\work\\app');
    expect(useSavedFoldersStore.getState().folders).toEqual(['C:\\Work\\App', 'C:\\Work\\Other']);
    expect(useSavedFoldersStore.getState().last).toBe('c:\\work\\app');
  });

  it('forgets a removed folder, and the last one if it was that folder', () => {
    const { save, remove } = useSavedFoldersStore.getState();
    save('C:\\Work\\App');
    remove('C:\\WORK\\app');
    expect(useSavedFoldersStore.getState().folders).toEqual([]);
    expect(useSavedFoldersStore.getState().last).toBeNull();
  });
});
