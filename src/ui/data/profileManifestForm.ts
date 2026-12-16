import type { ProfileManifest, RawProfileManifest } from '../../core/app/profile.js';

/** What the settings form edits. */
export interface SettingsForm {
  name: string;
  description: string;
  workflow: string;
  humanApproval: 'required' | 'none';
  designSystemPreset: string;
  auditFields: string[];
  icon: string;
}

/** The form's starting values: what the profile resolves to, which is what it actually uses. */
export function formFromManifest(resolved: ProfileManifest): SettingsForm {
  return {
    name: resolved.name,
    description: resolved.description ?? '',
    workflow: resolved.workflow,
    humanApproval: resolved.humanApproval,
    designSystemPreset: resolved.schema.designSystemPreset,
    auditFields: resolved.schema.auditFields,
    icon: resolved.ui?.icon ?? '',
  };
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * The manifest to save for a form. A field the profile only inherits stays unwritten unless the person changed it, so a
 * profile that extends another keeps following it for everything it did not touch. The id, `extends` and any other
 * field of the profile's own manifest are kept as they were.
 */
export function manifestFromForm(own: RawProfileManifest, resolved: ProfileManifest, form: SettingsForm): RawProfileManifest {
  const next: RawProfileManifest = { ...own, name: form.name.trim() };

  // Emptying the description removes it from this profile, which then shows the one it inherits, if any
  const description = form.description.trim();
  if (description) next.description = description;
  else delete next.description;

  if (own.workflow !== undefined || form.workflow !== resolved.workflow) next.workflow = form.workflow;
  if (own.humanApproval !== undefined || form.humanApproval !== resolved.humanApproval) next.humanApproval = form.humanApproval;

  const preset = form.designSystemPreset.trim();
  const fields = form.auditFields.map((f) => f.trim()).filter(Boolean);
  const schema = { ...own.schema };
  if (own.schema?.designSystemPreset !== undefined || preset !== resolved.schema.designSystemPreset) schema.designSystemPreset = preset;
  if (own.schema?.auditFields !== undefined || !sameList(fields, resolved.schema.auditFields)) schema.auditFields = fields;
  if (Object.keys(schema).length > 0) next.schema = schema;
  else delete next.schema;

  if (form.icon) next.ui = { ...own.ui, icon: form.icon };
  else if (own.ui?.icon !== undefined) {
    const { icon: _dropped, ...rest } = own.ui;
    if (Object.keys(rest).length > 0) next.ui = rest;
    else delete next.ui;
  }
  return next;
}
