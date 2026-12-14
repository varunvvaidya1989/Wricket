import { computePointsTableFromData } from '@/lib/wricket/domain/points';
import { DEFAULT_RULES, type Innings, type Match, type MatchFormat, type MatchResult, type PlayerRole, type Team, type Tournament } from '@/lib/wricket/domain/types';
import { orderedBracketMatches } from '@/lib/wricket/fixtures/bracket-projection';
import type { KnockoutBracket } from '@/lib/wricket/fixtures';
import { aggregateTournamentLeaderboard, type MvpResultRecord } from '@/lib/wricket/presentation/tournamentLeaderboard';
import { eligibleCompletedMatch, type StatisticsEvent, type StatisticsMatch } from '@/lib/wricket/presentation/completedStatistics';
import type { TournamentSponsor } from '@/lib/sponsors/types';
import { getSupabaseClient } from './client';
import { mapFixtureMatch, projectCanonicalFixtures, type GeneratedFixtureSetup } from './fixturesApi';
import type { TeamRosterSummary } from './teamManagementApi';
import type { TournamentEntryMode } from './tournamentRegistrationApi';
import { aggregateTournamentStatistics } from './tournamentStatsApi';

type PublicMatch = StatisticsMatch & {
  fixture_match_id: string | null; team_a_id: string; team_b_id: string; created_at: string;
  scheduled_at: string | null; venue: string | null; format: MatchFormat;
  result: (MatchResult & Record<string, unknown>) | null;
  oversPerInnings: number | null; playersPerSide: number | null;
};
type PublicInnings = Parameters<typeof projectCanonicalFixtures>[2][number] & {
  id: string; sequence: Innings['sequence']; bowling_team_id: string; is_follow_on: boolean;
};
type PublicTeam = Pick<Team, 'id' | 'name' | 'shortName' | 'colorHex'> & {
  logoUrl: string | null; createdAt: string; playerCount: number; captain: string | null;
  players: { id: string; name: string }[];
};
type PublicTournament = Pick<Tournament, 'id' | 'name' | 'format' | 'pointsWin' | 'pointsTie' | 'pointsLoss' | 'pointsNoResult'
  | 'plannedTeamCount' | 'playersPerTeam' | 'oversPerMatch'> & {
    startDate: string; endDate: string | null; createdAt: string; organizerName: string;
    location: string | null; latitude: number | null; longitude: number | null; description: string | null;
    socialMediaUrl: string | null; logoUrl: string | null; bannerUrl: string | null;
  };
export interface PublicTournamentDirectory {
  mode: TournamentEntryMode;
  open: boolean;
  players: { id: string; name: string; role: PlayerRole; teamNames: string[]; captain?: boolean; icon?: boolean }[];
}
interface WorkspaceResponse {
  tournament: PublicTournament;
  teams: PublicTeam[];
  matches: PublicMatch[];
  innings: PublicInnings[];
  snapshots: Parameters<typeof projectCanonicalFixtures>[1];
  stages: GeneratedFixtureSetup['stages'];
  groups: GeneratedFixtureSetup['groups'];
  fixtures: Parameters<typeof mapFixtureMatch>[0][];
  bracket: KnockoutBracket | null;
  directory: PublicTournamentDirectory | null;
  sponsors: TournamentSponsor[];
}
type StatisticsResponse = { events: StatisticsEvent[]; names: Record<string, string>; mvp: MvpResultRecord[] };

export const tournamentGuestWorkspaceApi = {
  async get(tournamentId: string) {
    const client = getSupabaseClient();
    const { data, error } = await client.rpc('get_guest_cricket_tournament_workspace', { p_tournament_id: tournamentId });
    if (error) throw error;
    if (!data) return null;
    const workspace = mapWorkspace(data as WorkspaceResponse);
    const logoPaths = workspace.sponsors.flatMap(sponsor => sponsor.logoPath ? [sponsor.logoPath] : []);
    if (logoPaths.length) {
      const signed = await client.storage.from('sponsor-logos').createSignedUrls(logoPaths, 300);
      const urls = new Map(signed.data?.map(logo => [logo.path, logo.signedUrl]));
      workspace.sponsors = workspace.sponsors.map(sponsor => ({
        ...sponsor, logoUrl: sponsor.logoPath ? urls.get(sponsor.logoPath) ?? undefined : undefined,
      }));
    }
    return workspace;
  },
  async statistics(workspace: GuestTournamentWorkspace) {
    const { data, error } = await getSupabaseClient().rpc('get_guest_cricket_tournament_statistics', {
      p_tournament_id: workspace.tournament.id,
    });
    if (error) throw error;
    if (!data) throw new Error('This tournament is no longer public.');
    const source = data as StatisticsResponse;
    return {
      stats: aggregateTournamentStatistics(workspace.publicMatches, source.events, new Map(Object.entries(source.names))),
      leaderboard: aggregateTournamentLeaderboard(source.mvp, workspace.publicMatches.filter(eligibleCompletedMatch),
        new Map(workspace.teams.map(team => [team.id, team.name]))),
    };
  },
};

export type GuestTournamentWorkspace = ReturnType<typeof mapWorkspace>;

function mapWorkspace(data: WorkspaceResponse) {
  const row = data.tournament;
  const tournament: Tournament = {
    id: row.id, cloudId: row.id, syncStatus: 'SYNCED', status: 'ACTIVE', name: row.name, format: row.format,
    startDate: Date.parse(row.startDate), endDate: row.endDate ? Date.parse(row.endDate) : undefined,
    createdAt: Date.parse(row.createdAt), location: row.location ?? undefined, description: row.description ?? undefined,
    latitude: row.latitude ?? undefined, longitude: row.longitude ?? undefined,
    socialMediaUrl: row.socialMediaUrl ?? undefined, logoUrl: row.logoUrl ?? undefined, bannerUrl: row.bannerUrl ?? undefined,
    plannedTeamCount: row.plannedTeamCount, playersPerTeam: row.playersPerTeam, oversPerMatch: row.oversPerMatch,
    pointsWin: row.pointsWin, pointsTie: row.pointsTie, pointsLoss: row.pointsLoss, pointsNoResult: row.pointsNoResult,
  };
  const teams: Team[] = data.teams.map(team => ({
    id: team.id, cloudId: team.id, tournamentId: row.id, name: team.name, shortName: team.shortName, colorHex: team.colorHex,
    logoUrl: team.logoUrl ?? undefined, createdAt: Date.parse(team.createdAt), syncStatus: 'SYNCED',
  }));
  const rosterSummaries = new Map<string, TeamRosterSummary>(data.teams.map(team => [
    team.id, { playerCount: team.playerCount, hasCaptain: Boolean(team.captain) },
  ]));
  const captainByTeamId = new Map(data.teams.flatMap(team => team.captain ? [[team.id, team.captain] as const] : []));
  const rosterPlayers = new Map(data.teams.map(team => [team.id, team.players]));
  const matches: Match[] = data.matches.map(match => ({
    id: match.id, tournamentId: row.id, format: match.format, teamAId: match.team_a_id, teamBId: match.team_b_id,
    rules: {
      ...DEFAULT_RULES[match.format],
      ...(match.oversPerInnings == null ? {} : { oversPerInnings: match.oversPerInnings }),
      ...(match.playersPerSide == null ? {} : { playersPerSide: match.playersPerSide }),
    },
    status: match.status === 'SCHEDULED' ? 'SETUP' : match.status as Match['status'],
    createdAt: Date.parse(match.created_at), scheduledAt: match.scheduled_at ? Date.parse(match.scheduled_at) : undefined,
    venue: match.venue ?? undefined, result: match.result ?? undefined,
  }));
  const inningsByMatch = new Map<string, Innings[]>();
  for (const item of data.innings) {
    const entries = inningsByMatch.get(item.match_id) ?? [];
    entries.push({
      id: item.id, matchId: item.match_id, sequence: item.sequence, battingTeamId: item.batting_team_id, bowlingTeamId: item.bowling_team_id,
      totalRuns: item.total_runs, totalWickets: item.total_wickets, totalBalls: item.total_balls,
      isClosed: item.status === 'COMPLETED', isFollowOn: item.is_follow_on, target: item.target ?? undefined,
    });
    inningsByMatch.set(item.match_id, entries);
  }
  const canonical = projectCanonicalFixtures(data.matches.flatMap(match => match.fixture_match_id
    ? [{ ...match, fixture_match_id: match.fixture_match_id }] : []), data.snapshots, data.innings);
  const fixtureMatches = data.fixtures.map(fixture => mapFixtureMatch(fixture, canonical.get(fixture.id)));
  if (data.bracket) {
    for (const round of data.bracket.rounds) {
      const current = fixtureMatches.filter(match => match.roundId === round.id);
      round.matches = orderedBracketMatches(round.matches, current);
    }
  }
  const generatedSetup = { stages: data.stages, groups: data.groups, matches: fixtureMatches, bracket: data.bracket };
  if (generatedSetup.stages.length && generatedSetup.stages.every(stage => stage.status === 'COMPLETED')) tournament.status = 'COMPLETED';
  const points = computePointsTableFromData(tournament, matches, inningsByMatch).filter(point => rosterSummaries.has(point.teamId));
  return {
    tournament, teams, captainByTeamId, rosterSummaries, rosterPlayers, matches, generatedSetup, points, inningsByMatch,
    publicMatches: data.matches, organizerName: row.organizerName, directory: data.directory, sponsors: data.sponsors,
  };
}
