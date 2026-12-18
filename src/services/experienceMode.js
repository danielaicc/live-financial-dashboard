// Experience mode ('simple' | 'advanced') persisted via ui_settings so the
// chosen density follows the user across devices without a schema migration.

import { getUiSetting, setUiSetting } from './uiSettings.js';

export const EXPERIENCE_MODE_KEY = 'experience-mode';
export const EXPERIENCE_MODES = Object.freeze(['simple', 'advanced']);
export const DEFAULT_EXPERIENCE_MODE = 'simple';

export class ExperienceModeError extends Error {}

export function normalizeExperienceMode(value) {
  const mode = typeof value === 'string' ? value : value?.mode;
  return { mode: EXPERIENCE_MODES.includes(mode) ? mode : DEFAULT_EXPERIENCE_MODE };
}

export function validateExperienceMode(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ExperienceModeError('Experience mode must be an object with mode "simple" or "advanced".');
  }
  if (!EXPERIENCE_MODES.includes(value.mode)) {
    throw new ExperienceModeError('Experience mode must be "simple" or "advanced".');
  }
  return { mode: value.mode };
}

export function getExperienceMode(db) {
  return normalizeExperienceMode(getUiSetting(db, EXPERIENCE_MODE_KEY));
}

export function setExperienceMode(db, value) {
  const validated = validateExperienceMode(value);
  return setUiSetting(db, EXPERIENCE_MODE_KEY, validated);
}
