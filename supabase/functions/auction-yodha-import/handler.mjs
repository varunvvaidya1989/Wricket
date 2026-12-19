import { CORS_HEADERS, UUID_PATTERN, bearerToken, json, parseJsonObject, readBody } from '../_shared/streaming/http.mjs';

const MAX_REQUEST_BYTES = 512 * 1024;
const MIN_SECRET_LENGTH = 32;

/** An error whose message may be shown to the organiser. */
export class ImportError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const fail = (status, code, error) => json(status, { code, error });
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const textValue = (value, max = 254) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const ROLES = ['BAT', 'BOWL', 'AR', 'WK'];
const ROLE_WORDS = [
  ['AR', /^(ar|(batting|bowling)?allround(er)?)$/],
  ['WK', /^(wk|wicketkeep(er|ing)|keeper|w(icket)?k(eeper)?bat(ter|sman|swoman)?)$/],
  ['BAT', /^bat(ter|sman|swoman|ting)?$/],
  ['BOWL', /^bowl(er|ing)?$/],
];
/** AuctionYodha profile role first, then the auction's own tags. Null means the organiser chooses. */
export function playingRole(role, tags = []) {
  for (const value of [role, ...tags]) {
    const word = textValue(value).toLowerCase().replace(/[^a-z]/g, '');
    const match = ROLE_WORDS.find(([, pattern]) => pattern.test(word));
    if (match) return match[0];
  }
  return null;
}

// What AuctionYodha said when it refused, in SportStage's words.
const PROVIDER_MESSAGES = {
  ACCOUNT_NOT_FOUND: 'No AuctionYodha account uses your verified email or phone. Sign in to SportStage with the same one, or add it to your SportStage account.',
  ACCOUNT_CONFLICT: 'Your email and phone belong to two different AuctionYodha accounts, so we cannot tell which organiser you are.',
  AUCTION_NOT_FOUND: 'This auction is not in a tournament you organise on AuctionYodha.',
  AUCTION_NOT_COMPLETED: 'Complete the auction in AuctionYodha before importing it.',
};

/** Server-to-server client. The secret never reaches the app. */
export function createAuctionYodhaClient({ url, secret, fetch }) {
  let origin;
  try { origin = new URL(url); } catch { return null; }
  const local = ['localhost', '127.0.0.1', 'host.docker.internal'].includes(origin.hostname);
  if ((origin.protocol !== 'https:' && !local) || typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) return null;
  return async body => {
    let response;
    let payload;
    try {
      response = await fetch(new URL('/api/integrations/sportstage', origin), {
        method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      payload = await response.json();
    } catch {
      throw new ImportError(502, 'PROVIDER_UNAVAILABLE', 'AuctionYodha did not respond. Try again.');
    }
    if (response.ok && payload?.contractVersion === 1) return payload;
    const message = PROVIDER_MESSAGES[payload?.code];
    if (message) throw new ImportError(response.status, payload.code, message);
    throw new ImportError(502, 'PROVIDER_UNAVAILABLE', 'AuctionYodha is unavailable right now. Try again later.');
  };
}

/** Only contacts this login has proved. Nothing the app sends can change them. */
export function verifiedContact(user) {
  const contact = {};
  if (user.email && user.email_confirmed_at) contact.email = user.email;
  if (user.phone && user.phone_confirmed_at) contact.phone = user.phone;
  if (!contact.email && !contact.phone) {
    throw new ImportError(403, 'CONTACT_REQUIRED', 'Verify your email or phone in SportStage first. We use it to find your AuctionYodha account.');
  }
  return contact;
}

/** AuctionYodha's squads plus the organiser's team matches, corrected details and exclusions. */
export function mergeChoices(squads, choices) {
  const teams = isObject(choices.teams) ? choices.teams : {};
  const players = isObject(choices.players) ? choices.players : {};
  const own = (source, key) => (Object.hasOwn(source, key) ? source[key] : undefined);
  return {
    tournament: squads.tournament, auction: squads.auction, squadVersion: squads.squadVersion,
    teams: squads.teams.map(team => {
      const target = own(teams, team.id);
      return {
        id: team.id, name: team.name, color: team.color, logoUrl: team.logoUrl,
        targetTeamId: typeof target === 'string' && UUID_PATTERN.test(target) ? target : null,
        players: team.players.map(player => {
          const given = own(players, player.id);
          const edit = isObject(given) ? given : {};
          const pick = (key, fallback) => (typeof edit[key] === 'string' ? textValue(edit[key]) : fallback ?? '');
          const role = pick('role', playingRole(player.role, player.tags));
          return {
            id: player.id, name: pick('name', player.name), phone: pick('phone', player.phone), email: pick('email', player.email),
            role: ROLES.includes(role) ? role : '', isCaptain: player.isCaptain === true, isIcon: player.isIcon === true,
            excluded: edit.excluded === true,
          };
        }),
      };
    }),
  };
}

/**
 * auction-yodha-import: { action: 'list' | 'preview' | 'import', tournamentId, auctionId?, squadVersion?, teams?, players? }
 * Every action checks the SportStage organiser here and the AuctionYodha
 * organiser there. Squads are always read again from AuctionYodha, never taken
 * from the app. Never logs names, emails or phone numbers.
 *
 * deps: { store, provider, log? }; a null store or provider means it is not configured.
 */
export function createAuctionYodhaImportHandler({ store, provider, log }) {
  return async request => {
    if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
    if (request.method !== 'POST') return fail(405, 'INVALID_REQUEST', 'POST required.');
    const token = bearerToken(request);
    if (!token) return fail(401, 'UNAUTHENTICATED', 'Sign in to import from AuctionYodha.');
    if (!store || !provider) return fail(503, 'NOT_CONFIGURED', 'AuctionYodha import is not available yet.');
    const raw = await readBody(request, MAX_REQUEST_BYTES);
    const body = raw === null ? null : parseJsonObject(raw);
    if (!body || typeof body.tournamentId !== 'string' || !UUID_PATTERN.test(body.tournamentId)) {
      return fail(400, 'INVALID_REQUEST', 'Choose a tournament.');
    }
    const { action, tournamentId } = body;
    const auctionId = textValue(body.auctionId, 200);
    if (!['list', 'preview', 'import'].includes(action) || (action !== 'list' && !auctionId)) {
      return fail(400, 'INVALID_REQUEST', 'Choose an auction.');
    }
    try {
      const user = await store.getUser(token);
      if (!user) return fail(401, 'UNAUTHENTICATED', 'Your session has expired. Sign in again.');
      // SportStage permission first: nobody else can use this to query AuctionYodha.
      await store.context(user.id, tournamentId, []);
      const contact = verifiedContact(user);

      if (action === 'list') {
        const { auctions } = await provider({ action, contact });
        const { linked, taken } = await store.context(user.id, tournamentId, [...new Set(auctions.map(auction => auction.tournamentId))]);
        return json(200, {
          linked: Boolean(linked),
          auctions: auctions.filter(auction => !linked || auction.tournamentId === linked)
            .map(auction => ({ ...auction, importedElsewhere: taken.includes(auction.tournamentId) })),
        });
      }

      const squads = await provider({ action: 'squads', contact, auctionId });
      const merged = mergeChoices(squads, body);
      if (action === 'preview') {
        return json(200, {
          tournamentName: squads.tournament.name, squadVersion: squads.squadVersion,
          ...await store.preview(user.id, tournamentId, merged),
        });
      }
      if (body.squadVersion !== squads.squadVersion) {
        throw new ImportError(409, 'SQUADS_CHANGED', 'The squads changed in AuctionYodha. Check them again before importing.');
      }
      return json(200, await store.import(user.id, tournamentId, merged));
    } catch (error) {
      if (error instanceof ImportError) return fail(error.status, error.code, error.message);
      log?.('auction-yodha-import.failed', { action });
      return fail(503, 'UNAVAILABLE', 'The import could not be completed. Nothing was saved. Try again.');
    }
  };
}

export function createAuctionImportStore(client) {
  const call = async (name, args) => {
    const { data, error } = await client.rpc(name, args);
    // P0001 is our own "raise exception", written for the organiser.
    if (error?.code === 'P0001') throw new ImportError(409, 'REFUSED', error.message);
    if (error) throw new Error(`${name} failed`);
    return data;
  };
  return {
    async getUser(token) {
      const { data, error } = await client.auth.getUser(token);
      if (error && (error.status ?? 0) >= 500) throw new Error('auth failed');
      return error ? null : data?.user ?? null;
    },
    context: (actor, tournament, externalIds) => call('auction_yodha_import_context', { p_actor: actor, p_tournament_id: tournament, p_external_tournament_ids: externalIds }),
    preview: (actor, tournament, squads) => call('preview_auction_yodha_import', { p_actor: actor, p_tournament_id: tournament, p_squads: squads }),
    import: (actor, tournament, squads) => call('import_auction_yodha_squads', { p_actor: actor, p_tournament_id: tournament, p_squads: squads }),
  };
}
