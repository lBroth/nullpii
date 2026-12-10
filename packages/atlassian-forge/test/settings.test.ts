// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_DISABLED_CATEGORIES, PII_LABELS } from 'nullpii';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, KIND_NAMES, parseSettings, scansProject } from '../src/settings.js';

const ON = { ...DEFAULT_SETTINGS, enabled: true };

describe('the kinds', () => {
  it('are every label the engine reports with its default policy', () => {
    const reported = PII_LABELS.filter(
      (l) => l !== 'O' && !(DEFAULT_DISABLED_CATEGORIES as readonly string[]).includes(l),
    );
    expect(Object.keys(KIND_NAMES).sort()).toEqual([...reported].sort());
  });
});

describe('the defaults', () => {
  it('scan nothing until an admin turns scanning on', () => {
    expect(scansProject(DEFAULT_SETTINGS, '10000')).toBe(false);
  });
});

describe('a project', () => {
  it('is scanned when every project is, or when it is chosen', () => {
    expect(scansProject(ON, '10000')).toBe(true);
    const chosen = { ...ON, allProjects: false, projectIds: ['20000'] };
    expect(scansProject(chosen, '10000')).toBe(false);
    expect(scansProject(chosen, '20000')).toBe(true);
  });
});

describe('settings sent by the page', () => {
  it('are kept as they are when already clean', () => {
    expect(parseSettings(ON)).toEqual({ settings: ON });
  });

  it('are kept without duplicates, kinds in their usual order', () => {
    const input = { ...ON, projectIds: ['1', '1'], kinds: ['secret', 'private_person', 'secret'] };
    expect(parseSettings(input)).toEqual({
      settings: { ...ON, projectIds: ['1'], kinds: ['private_person', 'secret'] },
    });
  });

  it.each([
    ['not an object', []],
    ['an unknown key', { ...ON, extra: true }],
    ['a switch left out', { ...ON, enabled: undefined }],
    ['a switch that is not a boolean', { ...ON, enabled: 'yes' }],
    ['a project id that is not a number', { ...ON, projectIds: ['SUP'] }],
    ['an unknown kind', { ...ON, kinds: ['private_date'] }],
    ['a kind from the prototype', { ...ON, kinds: ['toString'] }],
    ['an unknown audience for the originals', { ...ON, originals: 'everyone' }],
  ])('are refused with %s', (_why, input) => {
    expect(parseSettings(input)).toEqual({ error: 'Invalid settings.' });
  });

  it('need a project when not every project is scanned, and a kind', () => {
    expect(parseSettings({ ...ON, allProjects: false })).toEqual({
      error: 'Choose at least one project.',
    });
    expect(parseSettings({ ...ON, kinds: [] })).toEqual({
      error: 'Choose at least one kind of data.',
    });
  });
});
