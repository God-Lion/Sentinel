import { create } from 'zustand';

interface SavedFoldersStore {
  /** Codebase folders the user connected before, in the order they were first added. Kept on the server (see `PreferencesBridge`). */
  folders: string[];
  /** The folder connected last, reconnected when the app starts. Null when the user went back to the server workspace. */
  last: string | null;
  save: (folder: string) => void;
  remove: (folder: string) => void;
  setLast: (folder: string | null) => void;
}

/** Windows paths differ only by case, so two spellings of one folder must count as one. */
export const sameFolder = (a: string, b: string): boolean => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

export const useSavedFoldersStore = create<SavedFoldersStore>()((set) => ({
  folders: [],
  last: null,
  save: (folder) =>
    set((state) => ({
      folders: state.folders.some((f) => sameFolder(f, folder)) ? state.folders : [...state.folders, folder],
      last: folder,
    })),
  remove: (folder) =>
    set((state) => ({
      folders: state.folders.filter((f) => !sameFolder(f, folder)),
      last: state.last && sameFolder(state.last, folder) ? null : state.last,
    })),
  setLast: (last) => set({ last }),
}));
