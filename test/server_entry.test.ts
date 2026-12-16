import { describe, it, expect } from 'vitest';
import { applicationNames, loadApplication, loadApplications } from '../src/core/apps.js';

// One server entry (src/server.ts) hosts the applications it loads, side by side in one process.
describe('application registry', () => {
  it('lists the built-in clusters, godlion first: it is the default the server answers with', () => {
    expect(applicationNames()).toEqual(['godlion', 'serafort', 'assistant', 'improver']);
  });

  it('loads every application when none is named', async () => {
    const apps = await loadApplications();
    expect(apps.map((app) => app.id)).toEqual(['godlion', 'serafort', 'assistant', 'improver']);
    expect(apps.map((app) => app.name)).toEqual(['godlion', 'Serafort', 'Seraph', 'improver']);
  });

  it('loads only the ones named, in the order given', async () => {
    expect((await loadApplications(['serafort'])).map((app) => app.id)).toEqual(['serafort']);
    expect((await loadApplication('godlion')).assets.AGENTS_DIR).toMatch(/godlion[\\/]agents$/);
  });

  it('rejects a name that is not a cluster, including inherited object keys, and a name given twice', async () => {
    await expect(loadApplications(['nope'])).rejects.toThrow(/Unknown application "nope".*godlion, serafort/);
    await expect(loadApplications(['constructor'])).rejects.toThrow(/Unknown application/);
    await expect(loadApplications(['godlion', 'godlion'])).rejects.toThrow(/named twice/);
  });
});
