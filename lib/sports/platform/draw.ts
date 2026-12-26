/**
 * Suggested draws. The organiser can rearrange the layout before confirming it;
 * the server then creates the matches from exactly that layout.
 */

export type SportDrawFormat = 'ROUND_ROBIN' | 'KNOCKOUT';
/** Groups of entrants, or one list of bracket lines where null is a bye. */
export type SportDrawLayout = (string | null)[][];
export interface DrawSlot { line: number; index: number }

export const MAX_DRAW_MATCHES = 500;
export const MAX_KNOCKOUT_ENTRANTS = 256;

export const groupName = (groupNumber: number) => groupNumber <= 26 ? `Group ${String.fromCharCode(64 + groupNumber)}` : `Group ${groupNumber}`;

export function shuffled<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const next = [...items];
  for (let index = next.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [next[index], next[other]] = [next[other], next[index]];
  }
  return next;
}

/** Bracket lines by seed, so seeds 1 and 2 can only meet in the final: 1 8 5 4 3 6 7 2. */
export function seedLines(size: number): number[] {
  let lines = [1];
  while (lines.length < size) {
    const total = lines.length * 2 + 1;
    lines = lines.flatMap((seed, index) => index % 2 ? [total - seed, seed] : [seed, total - seed]);
  }
  return lines;
}

/** Entrants strongest first. Byes go to the strongest. */
export function knockoutLayout(entrants: readonly string[]): SportDrawLayout {
  let size = 2;
  while (size < entrants.length) size *= 2;
  return [seedLines(size).map(seed => entrants[seed - 1] ?? null)];
}

/** Entrants strongest first, dealt out in a snake so groups are balanced. */
export function groupLayout(entrants: readonly string[], groupCount: number): SportDrawLayout {
  const groups: string[][] = Array.from({ length: groupCount }, () => []);
  entrants.forEach((entrant, index) => {
    const row = Math.floor(index / groupCount);
    const column = index % groupCount;
    groups[row % 2 ? groupCount - 1 - column : column].push(entrant);
  });
  return groups;
}

/**
 * Bracket for group qualifiers, strongest first. First-round opponents come from
 * different groups wherever that is possible.
 */
export function qualifierLayout(qualifiers: readonly { entryId: string; group: number }[]): SportDrawLayout {
  const [lines] = knockoutLayout(qualifiers.map(item => item.entryId));
  const groupOf = new Map(qualifiers.map(item => [item.entryId, item.group]));
  const rank = new Map(qualifiers.map((item, index) => [item.entryId, index]));
  const clash = (a: string | null, b: string | null) => a !== null && b !== null && groupOf.get(a) === groupOf.get(b);
  // The weaker entrant of a pair is the one that moves, so strong entrants keep their lines.
  const weaker = (first: number) => (rank.get(lines[first] ?? '') ?? Infinity) > (rank.get(lines[first + 1] ?? '') ?? Infinity) ? first : first + 1;
  for (let first = 0; first < lines.length; first += 2) {
    if (!clash(lines[first], lines[first + 1])) continue;
    const from = weaker(first);
    const candidates = [];
    for (let other = 0; other < lines.length; other += 2) {
      if (other === first || lines[other] === null || lines[other + 1] === null) continue;
      const to = weaker(other);
      if (!clash(lines[from ^ 1], lines[to]) && !clash(lines[to ^ 1], lines[from])) candidates.push(to);
    }
    const distance = (line: number) => Math.abs((rank.get(lines[line] ?? '') ?? 0) - (rank.get(lines[from] ?? '') ?? 0));
    const to = candidates.sort((a, b) => distance(a) - distance(b))[0];
    if (to !== undefined) [lines[from], lines[to]] = [lines[to], lines[from]];
  }
  return [lines];
}

/** Why two places cannot be swapped, or undefined when they can. */
export function swapProblem(layout: SportDrawLayout, format: SportDrawFormat, a: DrawSlot, b: DrawSlot): string | undefined {
  if (format !== 'KNOCKOUT') return undefined;
  const [lines] = swapSlots(layout, a, b);
  for (let index = 0; index < lines.length; index += 2) {
    if (lines[index] === null && lines[index + 1] === null) return 'That would leave a match with nobody in it.';
  }
  return undefined;
}

export function swapSlots(layout: SportDrawLayout, a: DrawSlot, b: DrawSlot): SportDrawLayout {
  const next = layout.map(line => [...line]);
  [next[a.line][a.index], next[b.line][b.index]] = [next[b.line][b.index], next[a.line][a.index]];
  return next;
}

/** Moves an entrant to the end of another group. */
export function moveToGroup(layout: SportDrawLayout, from: DrawSlot, group: number): SportDrawLayout {
  const next = layout.map(line => [...line]);
  const [entrant] = next[from.line].splice(from.index, 1);
  next[group].push(entrant);
  return next;
}

export const drawEntrants = (layout: SportDrawLayout): string[] => layout.flat().filter((entry): entry is string => entry !== null);

export function drawMatchCount(layout: SportDrawLayout, format: SportDrawFormat, legs: number): number {
  if (format === 'KNOCKOUT') return Math.max(0, drawEntrants(layout).length - 1);
  return layout.reduce((total, group) => total + group.length * (group.length - 1) / 2, 0) * legs;
}

/** What stops a draw being confirmed, and what the organiser should know first. */
export function drawIssues(input: {
  layout: SportDrawLayout; format: SportDrawFormat; legs: number; approvedIds: readonly string[];
  isTournament: boolean; tieMatchCount: number; fromGroups?: boolean;
}): { blocking: string[]; warnings: string[] } {
  const { layout, format, approvedIds } = input;
  const blocking: string[] = [];
  const warnings: string[] = [];
  const placed = drawEntrants(layout);
  const approved = new Set(approvedIds);
  const gone = placed.filter(entry => !approved.has(entry)).length;
  const missing = approvedIds.filter(entry => !placed.includes(entry)).length;
  const count = (value: number, one: string, many: string) => value === 1 ? `1 ${one}` : `${value} ${many}`;
  if (gone) blocking.push(`${count(gone, 'entrant is', 'entrants are')} no longer approved. Make a new suggestion.`);
  if (format === 'ROUND_ROBIN' && layout.some(group => group.length < 2)) blocking.push('Every group needs at least two entrants.');
  const matches = drawMatchCount(layout, format, input.legs);
  if (matches > MAX_DRAW_MATCHES) blocking.push(`This draw has ${matches} matches. The limit is ${MAX_DRAW_MATCHES}: use more groups.`);
  if (input.isTournament && !input.tieMatchCount) blocking.push('Choose the matches played in each team tie.');
  if (input.isTournament && format === 'KNOCKOUT' && input.tieMatchCount && input.tieMatchCount % 2 === 0) {
    blocking.push('A knockout tie needs an odd number of matches so that one side wins.');
  }
  if (missing && !input.fromGroups) warnings.push(`${count(missing, 'approved entrant is', 'approved entrants are')} not in this draw.`);
  return { blocking, warnings };
}

export function knockoutRoundName(round: number, roundCount: number): string {
  const left = roundCount - round;
  return left === 0 ? 'Final' : left === 1 ? 'Semi-finals' : left === 2 ? 'Quarter-finals' : `Round of ${2 ** (left + 1)}`;
}

/** One match in a bracket: "Final", "Semi-final 2", "Round of 16, match 5". */
export function knockoutMatchName(round: number, position: number, roundCount: number): string {
  const name = knockoutRoundName(round, roundCount);
  return name === 'Final' ? name : name.endsWith('-finals') ? `${name.slice(0, -1)} ${position + 1}` : `${name}, match ${position + 1}`;
}

/** Where a fixture sits in its draw, or undefined for one added by hand. */
export function drawMatchLabel(draws: readonly { format: SportDrawFormat; layout: SportDrawLayout; matches: readonly { fixtureId?: string; groupNumber: number; round: number; position: number }[] }[], fixtureId: string): string | undefined {
  for (const draw of draws) {
    const match = draw.matches.find(item => item.fixtureId === fixtureId);
    if (!match) continue;
    if (draw.format === 'KNOCKOUT') return knockoutMatchName(match.round, match.position, Math.log2(draw.layout[0].length));
    return `${draw.layout.length > 1 ? `${groupName(match.groupNumber)} · ` : ''}Round ${match.round}`;
  }
  return undefined;
}

interface TableRow { entryId: string; group: number; rank: number; points: number; won: number; played: number }

/** The top places of every group: winners first, then runners-up, best record first. */
export function groupQualifiers(rows: readonly TableRow[], perGroup: number): { qualifiers: { entryId: string; group: number }[]; levelGroups: number[] } {
  const groups = new Map<number, TableRow[]>();
  for (const row of rows) groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  const levelGroups: number[] = [];
  const chosen: (TableRow & { place: number })[] = [];
  for (const [group, members] of [...groups].sort(([a], [b]) => a - b)) {
    const ordered = [...members].sort((a, b) => a.rank - b.rank || a.entryId.localeCompare(b.entryId));
    // Level across the cut: the table cannot say who goes through.
    if (ordered[perGroup] && ordered[perGroup].rank === ordered[perGroup - 1].rank) levelGroups.push(group);
    ordered.slice(0, perGroup).forEach((row, place) => chosen.push({ ...row, place }));
  }
  const rate = (row: TableRow) => row.played ? row.points / row.played : 0;
  chosen.sort((a, b) => a.place - b.place || rate(b) - rate(a) || a.group - b.group);
  return { qualifiers: chosen.map(({ entryId, group }) => ({ entryId, group })), levelGroups };
}
