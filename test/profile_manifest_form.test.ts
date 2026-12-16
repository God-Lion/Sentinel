import { describe, it, expect } from 'vitest';
import type { ProfileManifest, RawProfileManifest } from '../src/core/app/profile.js';
import { formFromManifest, manifestFromForm } from '../src/ui/data/profileManifestForm.js';
import { slugOf } from '../src/ui/components/studio/NewProfileDialog.js';
import { PROFILE_ID_RULE } from '../src/ui/hooks/useProfileEditorStore.js';

const resolved: ProfileManifest = {
  id: 'team',
  name: 'Team',
  description: 'Inherited words',
  extends: 'serafort',
  workflow: 'enterprise',
  pack: 'app',
  humanApproval: 'required',
  envPrefix: 'TEAM',
  schema: { designSystemPreset: 'EnterpriseBentoGlass', auditFields: ['ceo', 'cto'] },
  presets: [],
};
const bare: RawProfileManifest = { version: 1, id: 'team', name: 'Team', extends: 'serafort' };

describe('the settings form', () => {
  it('starts from what the profile resolves to', () => {
    expect(formFromManifest(resolved)).toEqual({
      name: 'Team',
      description: 'Inherited words',
      workflow: 'enterprise',
      humanApproval: 'required',
      designSystemPreset: 'EnterpriseBentoGlass',
      auditFields: ['ceo', 'cto'],
      icon: '',
    });
  });

  it('writes nothing new for fields that were only inherited and left alone', () => {
    const saved = manifestFromForm(bare, resolved, { ...formFromManifest(resolved), name: 'Renamed' });
    expect(saved).toEqual({ version: 1, id: 'team', name: 'Renamed', description: 'Inherited words', extends: 'serafort' });
    expect(saved.workflow).toBeUndefined();
    expect(saved.schema).toBeUndefined();
  });

  it('writes a field once it is changed, and keeps following the parent for the rest', () => {
    const form = { ...formFromManifest(resolved), workflow: 'partner', designSystemPreset: 'MyGlass', auditFields: ['ceo', 'cto', 'cfo'] };
    const saved = manifestFromForm(bare, resolved, form);
    expect(saved).toMatchObject({ workflow: 'partner', schema: { designSystemPreset: 'MyGlass', auditFields: ['ceo', 'cto', 'cfo'] } });
  });

  it('keeps writing a field the profile already set, even when it equals the parent\'s', () => {
    const own: RawProfileManifest = { ...bare, workflow: 'enterprise', schema: { designSystemPreset: 'EnterpriseBentoGlass' } };
    const saved = manifestFromForm(own, resolved, formFromManifest(resolved));
    expect(saved.workflow).toBe('enterprise');
    expect(saved.schema).toEqual({ designSystemPreset: 'EnterpriseBentoGlass' }); // auditFields still inherited
  });

  it('trims text, drops blank audit fields, and removes an emptied description', () => {
    const form = { ...formFromManifest(resolved), name: '  Padded  ', description: '   ', auditFields: [' ceo ', '', 'cto'] };
    const saved = manifestFromForm({ ...bare, description: 'Own words' }, resolved, form);
    expect(saved.name).toBe('Padded');
    expect(saved.description).toBeUndefined();
    expect(saved.schema).toBeUndefined(); // the trimmed fields equal the inherited ones
  });

  it('sets and clears the icon without touching the rest of ui', () => {
    const withIcon = manifestFromForm(bare, resolved, { ...formFromManifest(resolved), icon: 'rocket' });
    expect(withIcon.ui).toEqual({ icon: 'rocket' });
    const cleared = manifestFromForm({ ...bare, ui: { icon: 'rocket', color: 'primary' } }, resolved, formFromManifest(resolved));
    expect(cleared.ui).toEqual({ color: 'primary' });
    const gone = manifestFromForm({ ...bare, ui: { icon: 'rocket' } }, resolved, formFromManifest(resolved));
    expect(gone.ui).toBeUndefined();
  });

  it('keeps the id, extends and everything else it does not edit', () => {
    const own: RawProfileManifest = { ...bare, envPrefix: 'MINE', pack: 'app', presets: [{ title: 'T', description: 'D', isHighImpact: false }] };
    const saved = manifestFromForm(own, resolved, formFromManifest(resolved));
    expect(saved).toMatchObject({ id: 'team', extends: 'serafort', envPrefix: 'MINE', pack: 'app', presets: own.presets });
  });
});

describe('the id suggested from a profile name', () => {
  it.each([
    ['Night Shift Team', 'night-shift-team'],
    ['  Ops & Security!  ', 'ops-security'],
    ['2nd shift', 'nd-shift'],
    ['Équipe de nuit', 'quipe-de-nuit'],
    ['a'.repeat(60), 'a'.repeat(40)],
    ['Serafort', 'serafort'],
  ])('turns %j into %j', (name, id) => {
    expect(slugOf(name)).toBe(id);
    expect(PROFILE_ID_RULE.test(id)).toBe(true);
  });

  it('gives nothing, rather than an id the server would refuse, when the name has no usable letters', () => {
    for (const name of ['', '   ', '!!!', '123', 'é']) expect(slugOf(name)).toBe('');
  });
});

describe('the human approval setting', () => {
  it('is shown as the profile resolves it, and written only when the person changed it or the profile already set it', () => {
    expect(formFromManifest({ ...resolved, humanApproval: 'none' }).humanApproval).toBe('none');
    // untouched: a profile that only inherits the setting keeps following the profile it is based on
    expect(manifestFromForm(bare, resolved, formFromManifest(resolved))).not.toHaveProperty('humanApproval');
    // changed: now the profile says it openly
    expect(manifestFromForm(bare, resolved, { ...formFromManifest(resolved), humanApproval: 'none' })).toMatchObject({ humanApproval: 'none' });
    // set already: stays, even when it matches
    expect(manifestFromForm({ ...bare, humanApproval: 'required' }, resolved, formFromManifest(resolved))).toMatchObject({ humanApproval: 'required' });
  });

  it('survives being written to profile.yaml and read back', async () => {
    const { formatManifest } = await import('../src/core/app/profile_editor.js');
    const { RawManifestSchema } = await import('../src/core/app/profile.js');
    const { parse } = await import('yaml');
    const text = formatManifest({ version: 1, id: 'team', name: 'Team', extends: 'godlion', humanApproval: 'none' });
    expect(RawManifestSchema.parse(parse(text))).toMatchObject({ humanApproval: 'none' });
    expect(() => RawManifestSchema.parse({ id: 'team', humanApproval: 'maybe' })).toThrow();
  });
});
