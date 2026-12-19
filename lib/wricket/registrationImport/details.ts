import type { PlayerRole } from '@/lib/wricket/domain/types';

// The phone and identity rules mirror app_private.registration_phone_e164 and
// registration_identity_name. The migration test checks that they agree.

export function toImportPhone(value: string): string | null {
  const phone = value.replace(/[^0-9+]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(phone)) return phone;
  if (/^[6-9]\d{9}$/.test(phone)) return `+91${phone}`;
  if (/^0[6-9]\d{9}$/.test(phone)) return `+91${phone.slice(1)}`;
  if (/^91[6-9]\d{9}$/.test(phone)) return `+${phone}`;
  return null;
}

/** Also turns the non-breaking spaces common in pasted names into plain ones. */
export const cleanName = (value: string) => value.trim().replace(/\s+/g, ' ');
export const identityName = (value: string) => cleanName(value).toLowerCase();

const ROLE_ALIASES: Record<PlayerRole, string[]> = {
  BAT: ['bat', 'batter', 'batsman', 'batswoman', 'batting'],
  BOWL: ['bowl', 'bowler', 'bowling'],
  AR: ['ar', 'allrounder', 'allround'],
  WK: ['wk', 'wicketkeeper', 'keeper', 'wicketkeeping', 'wicketkeeperbatter', 'wicketkeeperbatsman', 'wkbatter', 'wkbatsman'],
};

const letters = (value: string) => value.toLowerCase().replace(/[^a-z]/g, '');

export function parseSkill(value: string): PlayerRole | null {
  const skill = letters(value);
  return (Object.keys(ROLE_ALIASES) as PlayerRole[]).find(role => ROLE_ALIASES[role].includes(skill)) ?? null;
}

export type ImportColumn = 'name' | 'skill' | 'email' | 'phone' | 'status';

const COLUMN_ALIASES: Record<ImportColumn, string[]> = {
  name: ['name', 'playername', 'fullname'],
  skill: ['skill', 'skills', 'role', 'playingrole', 'playerrole'],
  email: ['email', 'emailid', 'emailaddress', 'emailoptional'],
  phone: ['phone', 'phonenumber', 'phoneno', 'mobile', 'mobilenumber', 'mobileno', 'contactnumber', 'contactno'],
  status: ['status'],
};

export function parseHeader(value: string): ImportColumn | null {
  const header = letters(value);
  return (Object.keys(COLUMN_ALIASES) as ImportColumn[]).find(column => COLUMN_ALIASES[column].includes(header)) ?? null;
}
