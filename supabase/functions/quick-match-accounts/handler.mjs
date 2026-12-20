import { sharedSecretMatches } from '../_shared/streaming/webhookAuth.mjs';

const BATCH_SIZE = 25;
const MIN_SECRET_LENGTH = 32;

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

const bearer = request => /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;

/**
 * quick-match-accounts: called by pg_cron (app_private.request_quick_match_accounts)
 * with `Authorization: Bearer <QUICK_MATCH_ACCOUNTS_SECRET>`. For every number
 * typed in a started Quick match it links the player to the account with that
 * number, or creates an account the player opens later with a phone OTP.
 * All linking rules live in resolve_quick_match_contact. Safe to retry: an
 * account created before a crash is found by the next resolve.
 * Never logs names or phone numbers.
 */
export function createQuickMatchAccountsHandler({ store, secret, log }) {
  return async request => {
    if (request.method !== 'POST') return json(405, { error: 'POST required.' });
    if (!store || !secret || secret.length < MIN_SECRET_LENGTH) return json(503, { error: 'Quick match accounts are not configured.' });
    if (!(await sharedSecretMatches(bearer(request), secret))) return json(401, { error: 'Worker credential required.' });

    const counts = { checked: 0, linked: 0, created: 0, waiting: 0, failed: 0 };
    let contacts;
    try {
      contacts = await store.claim(BATCH_SIZE);
    } catch {
      log?.('quick-match-accounts.claim_failed', {});
      return json(503, { error: 'Quick match accounts could not run.' });
    }
    for (const contact of contacts) {
      counts.checked += 1;
      try {
        let outcome = await store.resolve(contact.contact_id);
        if (outcome === 'CREATE') {
          // false: somebody registered the number meanwhile; resolve finds them.
          const created = await store.createAccount(contact);
          outcome = await store.resolve(contact.contact_id);
          if (outcome === 'CREATE') throw new Error('account_not_found');
          if (created) counts.created += 1;
        }
        if (outcome === 'LINKED') counts.linked += 1;
        else if (outcome === 'WAITING') counts.waiting += 1;
      } catch (error) {
        counts.failed += 1;
        const code = typeof error?.code === 'string' ? error.code : 'unexpected';
        log?.('quick-match-accounts.contact_failed', { contactId: contact.contact_id, code });
        // If this fails too, the claim expires after five minutes and is retried.
        await store.fail(contact.contact_id, code).catch(() => undefined);
      }
    }
    return json(200, counts);
  };
}

export function createQuickMatchAccountStore(client) {
  const rpc = async (name, args) => {
    const { data, error } = await client.rpc(name, args);
    if (error) throw error;
    return data;
  };
  return {
    claim: async limit => (await rpc('claim_quick_match_contacts', { p_limit: limit })) ?? [],
    resolve: contactId => rpc('resolve_quick_match_contact', { p_contact_id: contactId }),
    fail: (contactId, code) => rpc('fail_quick_match_contact', { p_contact_id: contactId, p_error: code }),
    async createAccount(contact) {
      // The Auth admin endpoint is independent of the public signup hook.
      // No session, password or message is created: only an OTP sent to this
      // number can open the account. phone_confirm lets that OTP sign in.
      const { error } = await client.auth.admin.createUser({
        phone: contact.phone,
        phone_confirm: true,
        user_metadata: { display_name: contact.display_name },
        app_metadata: { created_via: 'quick_match' },
      });
      if (error?.code === 'phone_exists') return false;
      if (error) throw error;
      return true;
    },
  };
}
