import type { MatchStream } from '@/lib/streaming/contract';
import type { CloudLiveMatch } from '@/lib/supabase/liveMatchApi';
import { ballToken, ballsFromCommentary, currentOver, oversText, type BallTone } from '@/lib/wricket/presentation/broadcast';
import { buildCompleteScorecard } from '@/lib/wricket/presentation/spectatorScorecard';

/** Pure mappings behind the live video UI, kept apart from React so they can be tested. */

export type StreamViewKind = 'starting' | 'live' | 'reconnecting' | 'ended' | 'replay' | 'unavailable';

export interface StreamViewState {
  kind: StreamViewKind;
  /** HLS URL to load. Set for live, reconnecting (keeps the last frame) and replay. */
  source?: string;
  /** Message shown over or instead of the video. */
  title?: string;
  detail?: string;
  /** Whether a Retry action makes sense. */
  retry: boolean;
  /** Score overlay only on the live picture; a replay is not in sync with the current score. */
  showScoreBug: boolean;
  /** Short label for the top-left video badge. */
  badge: string;
}

export interface StreamViewInput {
  /** The player reported an error for the current source. */
  playerError?: boolean;
  /** False on a web browser that cannot play HLS natively. */
  hlsSupported?: boolean;
}

const UNSUPPORTED_DETAIL = 'This browser cannot play live video. Open SportStage on your phone or use Safari.';

/** Maps a stream row and the player's health to what the viewer sees. */
export function streamViewState(stream: MatchStream, input: StreamViewInput = {}): StreamViewState {
  const { playerError = false, hlsSupported = true } = input;
  const unavailable = (detail = 'The video could not be loaded.'): StreamViewState => ({
    kind: 'unavailable', title: 'Video unavailable', detail, retry: hlsSupported, showScoreBug: false, badge: 'VIDEO',
  });
  switch (stream.status) {
    case 'CREATED':
      return { kind: 'starting', title: 'Starting soon', detail: 'The video will appear here when the stream goes live.', retry: false, showScoreBug: false, badge: 'UPCOMING' };
    case 'LIVE':
      if (!stream.playbackUrl) return { kind: 'starting', title: 'Starting soon', detail: 'Connecting to the stream…', retry: false, showScoreBug: false, badge: 'UPCOMING' };
      if (!hlsSupported) return unavailable(UNSUPPORTED_DETAIL);
      if (playerError) return unavailable();
      return { kind: 'live', source: stream.playbackUrl, retry: false, showScoreBug: true, badge: 'LIVE' };
    case 'RECONNECTING':
      // Keep the player mounted so the last frame stays; a player error here is expected while the feed is down.
      return {
        kind: 'reconnecting', source: hlsSupported ? stream.playbackUrl : undefined, title: 'Reconnecting…',
        detail: 'The camera lost its connection. The video resumes automatically.', retry: false, showScoreBug: hlsSupported && Boolean(stream.playbackUrl), badge: 'LIVE',
      };
    case 'ENDED':
      if (stream.replayUrl) {
        if (!hlsSupported) return unavailable(UNSUPPORTED_DETAIL);
        if (playerError) return unavailable('The replay could not be loaded.');
        return { kind: 'replay', source: stream.replayUrl, retry: false, showScoreBug: false, badge: 'REPLAY' };
      }
      return { kind: 'ended', title: 'Stream ended', detail: 'Replay coming soon.', retry: false, showScoreBug: false, badge: 'ENDED' };
    case 'FAILED':
    default:
      return unavailable('The stream stopped because of a problem.');
  }
}

/** True when the badge on match cards should show. */
export function hasLiveVideo(stream: Pick<MatchStream, 'status'> | undefined): boolean {
  return stream?.status === 'LIVE' || stream?.status === 'RECONNECTING';
}

export interface ScoreBugBall { id: string; label: string; tone: BallTone }

export interface ScoreBugBatter { id: string; name: string; runs: number; balls: number }
export interface ScoreBugBowler { name: string; wickets: number; runs: number; overs: string }

export interface ScoreBugSnapshot {
  /** Changes whenever anything visible changes; used to skip duplicate pushes. */
  key: string;
  batting: string;
  bowling: string;
  runs: number;
  wickets: number;
  overs: string;
  balls: ScoreBugBall[];
  /** Not-out batters from the latest delivery, striker of that ball first. */
  batters: ScoreBugBatter[];
  /** Bowler of the latest delivery with innings figures. */
  bowler?: ScoreBugBowler;
  /** Chasing side's target, when set. */
  target?: number;
}

const stringId = (value: unknown) => typeof value === 'string' && value ? value : undefined;

/** The score bug content for the innings in play, or undefined before the first innings starts. */
export function scoreBugSnapshot(match: CloudLiveMatch): ScoreBugSnapshot | undefined {
  if (!match.innings) return undefined;
  const battingTeam = match.innings.battingTeamId === match.teamB.id ? match.teamB : match.teamA;
  const bowlingTeam = battingTeam.id === match.teamA.id ? match.teamB : match.teamA;
  const over = currentOver(ballsFromCommentary(match.commentary, match.innings.id));
  const balls = over.balls.slice(-6).map(ball => ({ id: ball.id, ...ballToken(ball) }));
  const overs = oversText(match.score.legalBalls);
  const inningsId = match.innings.id;
  const latest = match.commentary.find(event => event.kind === 'BALL_RECORDED' && event.payload.innings_id === inningsId);
  const card = latest ? buildCompleteScorecard(match).find(item => item.inningsId === inningsId) : undefined;
  const name = (id: string, fallback: string) => match.playerNames[id] ?? fallback;
  const batters = [stringId(latest?.payload.striker_id), stringId(latest?.payload.non_striker_id)]
    .filter((id): id is string => Boolean(id))
    .map(id => ({ id, row: card?.batters.find(batter => batter.id === id) }))
    .filter(({ row }) => !row?.out && row?.dismissal !== 'retired hurt')
    .map(({ id, row }) => ({ id, name: name(id, 'Batter'), runs: row?.runs ?? 0, balls: row?.balls ?? 0 }));
  const bowlerId = stringId(latest?.payload.bowler_id);
  const bowlerRow = bowlerId ? card?.bowlers.find(row => row.id === bowlerId) : undefined;
  const bowler = bowlerId ? { name: name(bowlerId, 'Bowler'), wickets: bowlerRow?.wickets ?? 0, runs: bowlerRow?.runs ?? 0, overs: oversText(bowlerRow?.balls ?? 0) } : undefined;
  const snapshot = {
    batting: battingTeam.shortName, bowling: bowlingTeam.shortName,
    runs: match.score.runs, wickets: match.score.wickets, overs, balls, batters, bowler, target: match.innings.target,
  };
  const people = [...batters.map(batter => `${batter.id}:${batter.runs}`), bowler ? `${bowler.name}:${bowler.wickets}-${bowler.runs}` : ''].join(',');
  return { key: `${inningsId}|${snapshot.runs}/${snapshot.wickets}|${overs}|${balls.map(ball => ball.id).join(',')}|${people}`, ...snapshot };
}

/** What a screen reader announces for the overlay. */
export function scoreBugAccessibilityLabel(snapshot: ScoreBugSnapshot): string {
  const over = snapshot.balls.length ? ` This over: ${snapshot.balls.map(ball => ball.tone === 'dot' ? 'dot' : ball.label).join(', ')}.` : '';
  const target = snapshot.target ? ` Target ${snapshot.target}.` : '';
  const batters = snapshot.batters.length ? ` Batting: ${snapshot.batters.map(batter => `${batter.name} ${batter.runs} off ${batter.balls}`).join(', ')}.` : '';
  const bowler = snapshot.bowler ? ` Bowling: ${snapshot.bowler.name} ${snapshot.bowler.wickets} for ${snapshot.bowler.runs}.` : '';
  return `Score on video: ${snapshot.batting} ${snapshot.runs} for ${snapshot.wickets} after ${snapshot.overs} overs, versus ${snapshot.bowling}.${target}${batters}${bowler}${over}`;
}

/** "Watch live" / "Watch replay" entry for match screens; undefined when there is nothing to watch. */
export function watchLink(stream: Pick<MatchStream, 'status' | 'replayUrl'> | undefined): { label: string; accessibilityLabel: string } | undefined {
  if (hasLiveVideo(stream)) return { label: 'Watch live', accessibilityLabel: 'Watch the live video of this match' };
  if (stream?.status === 'ENDED' && stream.replayUrl) return { label: 'Watch replay', accessibilityLabel: 'Watch the replay of this match' };
  return undefined;
}

export interface VideoFrameShape {
  /** Width / height of the player box. */
  aspectRatio: number;
  /** Fullscreen orientation that fits the picture. */
  fullscreenOrientation: 'landscape' | 'portrait';
}

const WIDE: VideoFrameShape = { aspectRatio: 16 / 9, fullscreenOrientation: 'landscape' };

/**
 * Player shape for the picture actually received. Unknown sizes (web, not yet
 * loaded) keep the 16:9 broadcast frame; upright phone video gets an upright
 * box (capped at 3:4 so it doesn't push the score off screen) and portrait fullscreen.
 */
export function videoFrameShape(size: { width: number; height: number } | null | undefined): VideoFrameShape {
  if (!size || !(size.width > 0) || !(size.height > 0)) return WIDE;
  if (size.height > size.width) return { aspectRatio: Math.max(3 / 4, size.width / size.height), fullscreenOrientation: 'portrait' };
  return { aspectRatio: size.width / size.height, fullscreenOrientation: 'landscape' };
}
