/**
 * Stateful fake of Google OAuth 2.0 and the YouTube Live Streaming API, served
 * through the `fetcher` the real clients in supabase/functions/_shared/youtube/google.mjs
 * accept. Tester-owned (streaming-tester): models the behaviour the YouTube
 * streaming requirements depend on, not every API detail.
 *
 * - Consent: `consent(url, email)` plays the Google consent screen for a URL
 *   from youtube-connect `start` and returns the callback URL Google would
 *   redirect to (one-time code, PKCE challenge remembered).
 * - Token endpoint: code exchange (client secret, redirect URI and PKCE
 *   verifier checked; codes are one-time), refresh, revoke.
 * - Data API: channels.list, liveBroadcasts insert/bind/transition/delete/list,
 *   liveStreams insert/list/delete, scoped to the token's Google account.
 *   Per-account `mode` reproduces the readiness outcomes.
 */

export type ChannelMode =
  /** Live and embedding allowed. */
  | 'ready'
  /** Live allowed, embedding refused (invalidEmbedSetting): no advanced features. */
  | 'noEmbed'
  /** liveStreamingNotEnabled. */
  | 'notLive'
  /** livePermissionBlocked on every insert. */
  | 'blocked'
  /** Probe (unlisted) succeeds; the public broadcast is refused as blocked (block discovered at create). */
  | 'blockedAtCreate'
  /** Probe succeeds with embedding; the public broadcast is refused for embedding (discovered at create). */
  | 'noEmbedAtCreate'
  /** Google account without a YouTube channel. */
  | 'noChannel';

export interface GoogleAccount { email: string; channelId: string; channelTitle: string; mode: ChannelMode }

interface Broadcast {
  id: string;
  email: string;
  lifeCycleStatus: 'ready' | 'live' | 'complete' | 'revoked';
  privacyStatus: string;
  madeForKids: unknown;
  latency: unknown;
  enableEmbed: unknown;
  enableAutoStart: unknown;
  enableAutoStop: unknown;
  enableDvr: unknown;
  recordFromStart: unknown;
  title: string;
  description: string;
  boundStreamId?: string;
  actualStartTime?: string;
  actualEndTime?: string;
}

export interface GoogleRequest { method: string; url: string; body: string }

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiError = (status: number, reason: string) =>
  json(status, { error: { code: status, message: `Detail for ${reason} that must never be shown`, errors: [{ reason, message: 'detail' }] } });

async function sha256Base64Url(text: string): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class FakeGoogle {
  readonly accounts = new Map<string, GoogleAccount>();
  readonly broadcasts = new Map<string, Broadcast>();
  readonly streams = new Map<string, { email: string; key: string }>();
  readonly requests: GoogleRequest[] = [];
  /** Every secret this fake handed out (codes, tokens, stream keys), for leak checks. */
  readonly issued = new Set<string>();
  private readonly codes = new Map<string, { email: string; challenge: string | null; scopes: string[]; redirectUri: string; used: boolean }>();
  private readonly refreshTokens = new Map<string, { email: string; revoked: boolean }>();
  private readonly accessTokens = new Map<string, string>();
  private counter = 0;
  /** When set, the next Data API call of this kind fails with [status, reason]. */
  readonly failNext = new Map<string, [number, string]>();

  constructor(private readonly client: { id: string; secret: string; redirectUri: string }) {}

  private next(prefix: string) {
    this.counter += 1;
    return `${prefix}${this.counter.toString().padStart(8, '0')}`;
  }

  addAccount(account: GoogleAccount) {
    this.accounts.set(account.email, account);
    return account;
  }

  /** A refresh token Google already issued (the SportStage fallback secret). */
  grantRefreshToken(email: string, token: string) {
    this.refreshTokens.set(token, { email, revoked: false });
    this.issued.add(token);
  }

  isRevoked(token: string) {
    return this.refreshTokens.get(token)?.revoked === true;
  }

  /** Refresh tokens issued for an account through the consent flow. */
  refreshTokensOf(email: string) {
    return [...this.refreshTokens.entries()].filter(([, value]) => value.email === email).map(([token, value]) => ({ token, ...value }));
  }

  /**
   * The consent screen: returns the URL Google redirects to. `scopes` are what
   * the user left ticked (granular consent); `deny` = the user pressed Cancel.
   */
  async consent(consentUrl: string, email: string, { scopes, deny = false }: { scopes?: string[]; deny?: boolean } = {}): Promise<string> {
    const url = new URL(consentUrl);
    if (url.origin + url.pathname !== 'https://accounts.google.com/o/oauth2/v2/auth') throw new Error(`Not a Google consent URL: ${url.origin}`);
    const params = url.searchParams;
    if (params.get('client_id') !== this.client.id) throw new Error('Wrong client id');
    const redirectUri = params.get('redirect_uri') ?? '';
    if (redirectUri !== this.client.redirectUri) throw new Error('redirect_uri not registered');
    const callback = new URL(redirectUri);
    callback.searchParams.set('state', params.get('state') ?? '');
    if (deny) {
      callback.searchParams.set('error', 'access_denied');
      return callback.toString();
    }
    const code = this.next('4/code-');
    this.issued.add(code);
    this.codes.set(code, {
      email,
      challenge: params.get('code_challenge_method') === 'S256' ? params.get('code_challenge') : null,
      scopes: scopes ?? (params.get('scope') ?? '').split(' '),
      redirectUri,
      used: false,
    });
    callback.searchParams.set('code', code);
    return callback.toString();
  }

  goLive(videoId: string, at: string) {
    const broadcast = this.broadcasts.get(videoId);
    if (!broadcast) throw new Error(`No broadcast ${videoId}`);
    broadcast.lifeCycleStatus = 'live';
    broadcast.actualStartTime = at;
  }

  finish(videoId: string, at: string) {
    const broadcast = this.broadcasts.get(videoId);
    if (!broadcast) throw new Error(`No broadcast ${videoId}`);
    broadcast.lifeCycleStatus = 'complete';
    broadcast.actualEndTime = at;
  }

  /** Requests to the Data API (path after /youtube/v3), e.g. "POST /liveBroadcasts". */
  apiCalls() {
    return this.requests.filter(r => r.url.startsWith('https://www.googleapis.com/youtube/v3'))
      .map(r => `${r.method} ${new URL(r.url).pathname.replace('/youtube/v3', '')}`);
  }

  readonly fetcher = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : '';
    this.requests.push({ method, url: url.toString(), body });
    if (url.origin === 'https://oauth2.googleapis.com') {
      const form = new URLSearchParams(body);
      return url.pathname === '/token' ? this.token(form) : this.revoke(form);
    }
    if (url.origin === 'https://www.googleapis.com' && url.pathname.startsWith('/youtube/v3/')) {
      const headers = new Headers(init.headers);
      return this.api(method, url, headers.get('Authorization') ?? '', body);
    }
    return new Response('not found', { status: 404 });
  };

  private async token(form: URLSearchParams): Promise<Response> {
    if (form.get('client_id') !== this.client.id || form.get('client_secret') !== this.client.secret) return json(401, { error: 'invalid_client' });
    const issueAccess = (email: string) => {
      const token = this.next('ya29.access-');
      this.issued.add(token);
      this.accessTokens.set(token, email);
      return token;
    };
    if (form.get('grant_type') === 'authorization_code') {
      const grant = this.codes.get(form.get('code') ?? '');
      if (!grant || grant.used || grant.redirectUri !== form.get('redirect_uri')) return json(400, { error: 'invalid_grant' });
      grant.used = true;
      if (grant.challenge && await sha256Base64Url(form.get('code_verifier') ?? '') !== grant.challenge) return json(400, { error: 'invalid_grant' });
      const refresh = this.next('1//refresh-');
      this.issued.add(refresh);
      this.refreshTokens.set(refresh, { email: grant.email, revoked: false });
      return json(200, { access_token: issueAccess(grant.email), refresh_token: refresh, expires_in: 3599, scope: grant.scopes.join(' '), token_type: 'Bearer' });
    }
    if (form.get('grant_type') === 'refresh_token') {
      const grant = this.refreshTokens.get(form.get('refresh_token') ?? '');
      if (!grant || grant.revoked) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      return json(200, { access_token: issueAccess(grant.email), expires_in: 3599, token_type: 'Bearer' });
    }
    return json(400, { error: 'unsupported_grant_type' });
  }

  private revoke(form: URLSearchParams): Response {
    const token = form.get('token') ?? '';
    const grant = this.refreshTokens.get(token);
    if (grant) {
      grant.revoked = true;
      for (const [access, email] of this.accessTokens) if (email === grant.email) this.accessTokens.delete(access);
      return new Response(null, { status: 200 });
    }
    if (this.accessTokens.delete(token)) return new Response(null, { status: 200 });
    return json(400, { error: 'invalid_token' });
  }

  private api(method: string, url: URL, authorization: string, body: string): Response {
    const email = this.accessTokens.get(authorization.replace(/^Bearer /, ''));
    if (!email) return apiError(401, 'authError');
    const account = this.accounts.get(email);
    if (!account) return apiError(403, 'forbidden');
    const path = url.pathname.replace('/youtube/v3', '');
    const kind = `${method} ${path}`;
    const failure = this.failNext.get(kind);
    if (failure) {
      this.failNext.delete(kind);
      return apiError(failure[0], failure[1]);
    }
    const q = url.searchParams;
    const owned = (id: string | null) => {
      const broadcast = id ? this.broadcasts.get(id) : undefined;
      return broadcast && broadcast.email === email ? broadcast : undefined;
    };
    switch (kind) {
      case 'GET /channels':
        return json(200, account.mode === 'noChannel' ? { items: [] } : { items: [{ id: account.channelId, snippet: { title: account.channelTitle } }] });
      case 'POST /liveBroadcasts': {
        if (account.mode === 'noChannel') return apiError(403, 'liveStreamingNotEnabled');
        const payload = JSON.parse(body) as { snippet: Record<string, string>; status: Record<string, unknown>; contentDetails: Record<string, unknown> };
        const isPublic = payload.status.privacyStatus === 'public';
        if (account.mode === 'blocked' || (account.mode === 'blockedAtCreate' && isPublic)) return apiError(403, 'livePermissionBlocked');
        if (account.mode === 'notLive') return apiError(403, 'liveStreamingNotEnabled');
        if ((account.mode === 'noEmbed' || (account.mode === 'noEmbedAtCreate' && isPublic)) && payload.contentDetails.enableEmbed) {
          return apiError(403, 'invalidEmbedSetting');
        }
        const id = this.next('vid');
        this.broadcasts.set(id, {
          id, email, lifeCycleStatus: 'ready', privacyStatus: String(payload.status.privacyStatus), madeForKids: payload.status.selfDeclaredMadeForKids,
          latency: payload.contentDetails.latencyPreference, enableEmbed: payload.contentDetails.enableEmbed,
          enableAutoStart: payload.contentDetails.enableAutoStart, enableAutoStop: payload.contentDetails.enableAutoStop,
          enableDvr: payload.contentDetails.enableDvr, recordFromStart: payload.contentDetails.recordFromStart,
          title: payload.snippet.title, description: payload.snippet.description,
        });
        return json(200, { id, kind: 'youtube#liveBroadcast' });
      }
      case 'POST /liveStreams': {
        const id = this.next('stream');
        const key = this.next('yt-key-');
        this.issued.add(key);
        this.streams.set(id, { email, key });
        return json(200, { id, kind: 'youtube#liveStream' });
      }
      case 'POST /liveBroadcasts/bind': {
        const broadcast = owned(q.get('id'));
        const stream = this.streams.get(q.get('streamId') ?? '');
        if (!broadcast) return apiError(404, 'liveBroadcastNotFound');
        if (!stream || stream.email !== email) return apiError(404, 'liveStreamNotFound');
        broadcast.boundStreamId = q.get('streamId') ?? undefined;
        return json(200, { id: broadcast.id });
      }
      case 'POST /liveBroadcasts/transition': {
        const broadcast = owned(q.get('id'));
        if (!broadcast) return apiError(404, 'liveBroadcastNotFound');
        if (q.get('broadcastStatus') !== 'complete') return apiError(400, 'invalidTransition');
        if (broadcast.lifeCycleStatus === 'complete') return apiError(403, 'redundantTransition');
        if (broadcast.lifeCycleStatus !== 'live') return apiError(403, 'invalidTransition');
        broadcast.lifeCycleStatus = 'complete';
        broadcast.actualEndTime = new Date().toISOString();
        return json(200, { id: broadcast.id, status: { lifeCycleStatus: 'complete' } });
      }
      case 'DELETE /liveBroadcasts': {
        if (!owned(q.get('id'))) return apiError(404, 'liveBroadcastNotFound');
        this.broadcasts.delete(q.get('id') ?? '');
        return new Response(null, { status: 204 });
      }
      case 'DELETE /liveStreams': {
        const stream = this.streams.get(q.get('id') ?? '');
        if (!stream || stream.email !== email) return apiError(404, 'liveStreamNotFound');
        this.streams.delete(q.get('id') ?? '');
        return new Response(null, { status: 204 });
      }
      case 'GET /liveBroadcasts': {
        const ids = (q.get('id') ?? '').split(',').filter(Boolean);
        if (ids.length > 50) return apiError(400, 'invalidValue');
        return json(200, {
          items: ids.map(id => owned(id)).filter((b): b is Broadcast => Boolean(b)).map(b => ({
            id: b.id, snippet: { actualStartTime: b.actualStartTime, actualEndTime: b.actualEndTime }, status: { lifeCycleStatus: b.lifeCycleStatus },
          })),
        });
      }
      case 'GET /liveStreams': {
        const stream = this.streams.get(q.get('id') ?? '');
        if (!stream || stream.email !== email) return json(200, { items: [] });
        return json(200, { items: [{ id: q.get('id'), cdn: { ingestionInfo: { rtmpsIngestionAddress: 'rtmps://a.rtmps.youtube.com/live2', streamName: stream.key } } }] });
      }
      default:
        return apiError(404, 'notFound');
    }
  }
}
