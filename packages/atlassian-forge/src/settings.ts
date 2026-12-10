// SPDX-License-Identifier: Apache-2.0
// The site's settings, chosen by a Jira admin on the app's admin page.

import { kvs } from '@forge/kvs';
import type { PiiCategory } from 'nullpii';

/** The kinds the engine reports with its default policy, as the settings page names them. */
export const KIND_NAMES = {
  private_person: 'Names',
  private_email: 'Email addresses',
  private_phone: 'Phone numbers',
  private_address: 'Postal addresses',
  account_number: 'Account and card numbers',
  secret: 'Passwords, keys and tokens',
  private_url: 'Private links',
  private_ip: 'IP addresses',
  private_mac: 'MAC addresses',
  private_passport: 'Passport numbers',
  private_driver_license: 'Driving licence numbers',
  private_vehicle_id: 'Vehicle numbers',
  private_geolocation: 'Coordinates',
} as const satisfies Partial<Record<PiiCategory, string>>;

/** A kind of finding an admin can choose to replace. */
export type Kind = keyof typeof KIND_NAMES;

const KINDS = Object.keys(KIND_NAMES) as Kind[];
const KIND_LIST: readonly string[] = KINDS;

/** Who may see the originals: project admins of the issue's project, or Jira admins only. */
export type OriginalsAccess = 'project-admins' | 'jira-admins';

const ACCESS: readonly string[] = ['project-admins', 'jira-admins'] satisfies OriginalsAccess[];

/** What a Jira admin chose on the settings page. */
export interface Settings {
  /** The switch for the whole site. */
  readonly enabled: boolean;
  /** Every project, or only {@link Settings.projectIds}. */
  readonly allProjects: boolean;
  readonly projectIds: readonly string[];
  /** Replaced in issues and masked by the Rovo action; other findings are dropped. */
  readonly kinds: readonly Kind[];
  readonly originals: OriginalsAccess;
}

/** Nothing is rewritten until an admin turns scanning on. */
export const DEFAULT_SETTINGS: Settings = {
  enabled: false,
  allProjects: true,
  projectIds: [],
  kinds: KINDS,
  originals: 'project-admins',
};

/** In place of a stored record that fails the check: scanning off, and originals for Jira admins
 * only, the narrowest choice an admin may have made. */
const UNREADABLE_SETTINGS: Settings = { ...DEFAULT_SETTINGS, originals: 'jira-admins' };

const SETTINGS_KEY = 'nullpii-settings';
/** Whether this function instance already logged the invalid record. Module state against the
 * repo rule, because settings are read on every event, scan and panel poll: one line per instance,
 * not one per read. Reset by a valid read, so a record that turns invalid again is logged again. */
let warnedInvalid = false;
const SETTINGS_FIELDS: readonly string[] = Object.keys(DEFAULT_SETTINGS);
const PROJECT_ID = /^\d{1,18}$/;
const INVALID = { error: 'Invalid settings.' } as const;

/** The stored settings: the defaults before an admin saved any, and {@link UNREADABLE_SETTINGS}
 * while the stored record fails the check. */
export async function readSettings(): Promise<Settings> {
  const { settings, invalid } = await readSettingsToEdit();
  // A record saved by another version, or written by hand, never reaches the scans.
  if (invalid && !warnedInvalid) {
    console.warn('stored settings are not valid: scanning is off until they are saved');
  }
  warnedInvalid = invalid;
  return settings;
}

/** An invalid record reads as {@link UNREADABLE_SETTINGS}: the settings page shows them, so that
 * saving replaces the record. */
export async function readSettingsToEdit(): Promise<{
  readonly settings: Settings;
  readonly invalid: boolean;
}> {
  const stored = await kvs.get<unknown>(SETTINGS_KEY);
  if (stored === undefined || stored === null)
    return { settings: DEFAULT_SETTINGS, invalid: false };
  const parsed = parseSettings(stored);
  if ('error' in parsed) return { settings: UNREADABLE_SETTINGS, invalid: true };
  return { settings: parsed.settings, invalid: false };
}

/** Stores settings that {@link parseSettings} accepted. */
export async function writeSettings(settings: Settings): Promise<void> {
  await kvs.set(SETTINGS_KEY, settings);
}

/** Whether two lists name the same kinds, in the settings' order. */
export const sameKinds = (a: readonly string[] | undefined, b: readonly string[]) =>
  a?.join() === b.join();

/** Whether the app scans and redacts the issues of `projectId`. */
export function scansProject(settings: Settings, projectId: string): boolean {
  return settings.enabled && (settings.allProjects || settings.projectIds.includes(projectId));
}

function isStringList(value: unknown, valid: (s: string) => boolean): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string' && valid(v));
}

/** Settings sent by the page, checked; an error to show when they cannot be saved. */
export function parseSettings(
  input: unknown,
): { readonly settings: Settings } | { readonly error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return INVALID;
  if (Object.keys(input).some((key) => !SETTINGS_FIELDS.includes(key))) return INVALID;
  const { enabled, allProjects, projectIds, kinds, originals } = input as Record<string, unknown>;
  if (typeof enabled !== 'boolean' || typeof allProjects !== 'boolean') return INVALID;
  if (!isStringList(projectIds, (id) => PROJECT_ID.test(id))) return INVALID;
  if (!isStringList(kinds, (k) => KIND_LIST.includes(k))) return INVALID;
  if (typeof originals !== 'string' || !ACCESS.includes(originals)) return INVALID;
  if (!allProjects && projectIds.length === 0) return { error: 'Choose at least one project.' };
  if (kinds.length === 0) return { error: 'Choose at least one kind of data.' };
  return {
    settings: {
      enabled,
      allProjects,
      projectIds: [...new Set(projectIds)],
      kinds: KINDS.filter((k) => kinds.includes(k)),
      originals: originals as OriginalsAccess,
    },
  };
}
