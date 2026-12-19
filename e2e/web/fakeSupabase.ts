import type { Page } from '@playwright/test';

// Signs in a fake organiser and answers every Supabase call locally. Other hosts are blocked.
export const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
export const TOURNAMENT = '00000000-0000-4000-8000-0000000000b1';
const SPORT = '00000000-0000-4000-8000-0000000000e1';

export interface FakeCall { path: string; url: URL; body: () => any; reply: (json: unknown, status?: number) => Promise<void> }

/** `answer` returns undefined for calls that should get the shared default. */
export async function fakeSupabase(page: Page, flagEnabled: () => boolean, answer: (call: FakeCall) => Promise<void> | undefined) {
  const user = { id: ACCOUNT, aud: 'authenticated', role: 'authenticated', email: 'owner@example.com', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' };
  const token = [{ alg: 'none' }, { sub: ACCOUNT, exp: 4102444800 }, 'x'].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  const session = { access_token: token, refresh_token: 'fake', token_type: 'bearer', expires_in: 3600, expires_at: 4102444800, user };
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), ['sb-127-auth-token', JSON.stringify(session)]);
  await page.context().route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort('blockedbyclient');
    if (url.port !== '54321') return route.continue();
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const reply = (json: unknown, status = 200) => route.fulfill({ status, headers, json });
    const path = url.pathname.replace('/rest/v1/', '');
    const answered = answer({ path, url, reply, body: () => request.postDataJSON() });
    if (answered) return answered;
    switch (path) {
      case 'profiles': return reply([{ id: ACCOUNT, display_name: 'Owner', avatar_url: null, onboarding_status: 'COMPLETED', primary_sport_id: SPORT }]);
      case 'account_sports': return reply([{ sport_id: SPORT, access_status: 'ACTIVE', is_primary: true }]);
      case 'sports': return reply([{ id: SPORT, code: 'CRICKET', name: 'Cricket', availability_status: 'AVAILABLE', app_route: '/wricket', display_order: 1 }]);
      case 'account_details': return reply([{ account_id: ACCOUNT, contact_email: 'owner@example.com', contact_phone: '+919876500000', age: 30, country_code: 'IN', state_name: 'MH', city: 'Pune', completed_at: '2026-01-01T00:00:00Z' }]);
      case 'sport_feature_flags': return reply([{ feature_key: 'tournament_excel_import', sport_id: null, enabled: flagEnabled(), rollout_percentage: 100, config: {} }]);
      default: return reply([]);
    }
  });
}
