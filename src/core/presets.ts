/**
 * The tasks a profile offers as one-click starting points live in the profile itself (`presets:` in its `profile.yaml`,
 * inline or as a JSON file beside it), so they are data, not UI code. `loadPresets` reads one such file; a broken or
 * missing file offers no presets rather than breaking the whole catalog.
 */
export { readPresetsFile as loadPresets } from './app/profile.js';
