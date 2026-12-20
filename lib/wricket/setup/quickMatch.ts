import { normalizeE164Phone } from '@/lib/auth/phone';

export interface QuickPlayerDraft { key: string; name: string; phone: string }
export interface QuickTeamDraft { teamId: string; name: string; players: QuickPlayerDraft[] }
export interface QuickMatchDraft { a: QuickTeamDraft; b: QuickTeamDraft }
export type QuickSide = 'a' | 'b';

export interface QuickPlayerInput { name: string; phone: string | null }
export interface QuickTeamInput { teamId: string; name: string; shortName: string; colorHex: string; players: QuickPlayerInput[] }

export const QUICK_TEAM_COLORS: Readonly<Record<QuickSide, string>> = { a: '#B8F34A', b: '#6EC6FF' };
export const QUICK_MATCH_MIN_PLAYERS = 2;
const INITIAL_ROWS = 2;

export function emptyQuickTeam(newId: () => string): QuickTeamDraft {
  return { teamId: newId(), name: '', players: Array.from({ length: INITIAL_ROWS }, () => ({ key: newId(), name: '', phone: '' })) };
}

export function emptyQuickMatch(newId: () => string): QuickMatchDraft {
  return { a: emptyQuickTeam(newId), b: emptyQuickTeam(newId) };
}

/** +91XXXXXXXXXX, or null when the text is not an Indian mobile number. */
export function quickMatchPhone(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  const phone = trimmed.startsWith('+') ? normalizeE164Phone(trimmed)
    : digits.length === 12 && digits.startsWith('91') ? `+${digits}`
      : `+91${digits.replace(/^0/, '')}`;
  return phone && /^\+91[6-9]\d{9}$/.test(phone) ? phone : null;
}

export function quickTeamShortName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words.map(word => Array.from(word)[0]).join('') : words[0] ?? '';
  return Array.from(letters).slice(0, 4).join('').toUpperCase().slice(0, 4);
}

export function isQuickTeamEmpty(team: QuickTeamDraft): boolean {
  return !team.name.trim() && team.players.every(player => !player.name.trim() && !player.phone.trim());
}

/**
 * Checks the typed teams. A side left completely empty is returned as
 * undefined: the organiser picks an existing team for it in the next step.
 */
export function prepareQuickMatch(draft: QuickMatchDraft): { teams: Partial<Record<QuickSide, QuickTeamInput>>; error?: string } {
  const teams: Partial<Record<QuickSide, QuickTeamInput>> = {};
  const owners = new Map<string, string>();
  for (const side of ['a', 'b'] as const) {
    const team = draft[side];
    if (isQuickTeamEmpty(team)) continue;
    const label = `Team ${side.toUpperCase()}`;
    const name = team.name.trim().replace(/\s+/g, ' ');
    if (name.length < 2) return { teams: {}, error: `Enter a name for ${label}.` };
    const players: QuickPlayerInput[] = [];
    for (const player of team.players) {
      const playerName = player.name.trim().replace(/\s+/g, ' ');
      const phoneInput = player.phone.trim();
      if (!playerName && !phoneInput) continue;
      if (!playerName) return { teams: {}, error: `Enter a name for the player with number ${phoneInput} in ${name}.` };
      const phone = phoneInput ? quickMatchPhone(phoneInput) : null;
      if (phoneInput && !phone) return { teams: {}, error: `Enter a valid 10-digit Indian mobile number for ${playerName}.` };
      if (phone) {
        const other = owners.get(phone);
        if (other) return { teams: {}, error: `${other} and ${playerName} have the same mobile number.` };
        owners.set(phone, playerName);
      }
      players.push({ name: playerName, phone });
    }
    if (players.length < QUICK_MATCH_MIN_PLAYERS) {
      return { teams: {}, error: `Add at least ${QUICK_MATCH_MIN_PLAYERS} players to ${name}.` };
    }
    teams[side] = { teamId: team.teamId, name, shortName: quickTeamShortName(name), colorHex: QUICK_TEAM_COLORS[side], players };
  }
  if (!teams.a && !teams.b) return { teams, error: 'Enter at least one team, or skip to use your existing teams.' };
  if (teams.a && teams.b && teams.a.name.toLowerCase() === teams.b.name.toLowerCase()) {
    return { teams: {}, error: 'Give the two teams different names.' };
  }
  return { teams };
}
