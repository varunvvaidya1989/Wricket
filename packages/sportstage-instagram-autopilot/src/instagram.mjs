// Minimal Instagram Graph API content-publishing client (built-in fetch, no dependencies).
// Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const looksLikeVideo = url => /\.(mp4|mov)(\?|$)/i.test(url);

export function createInstagramClient({ accessToken, userId, host = 'graph.instagram.com', version = 'v23.0', fetchImpl = fetch, pollMs = 5000, maxPolls = 120 }) {
  if (!accessToken) throw new Error('IG_ACCESS_TOKEN is not set.');
  if (!userId) throw new Error('IG_USER_ID is not set.');
  const base = `https://${host}/${version}`;

  async function call(method, path, params = {}) {
    const url = new URL(`${base}/${path}`);
    const body = new URLSearchParams();
    const target = method === 'GET' ? url.searchParams : body;
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') target.set(key, String(value));
    target.set('access_token', accessToken);
    const response = await fetchImpl(url, method === 'GET' ? { method } : { method, body });
    const json = await response.json().catch(() => ({}));
    if (!response.ok || json.error) {
      const error = new Error(`Instagram ${method} ${path} failed: ${json.error?.message ?? `HTTP ${response.status}`}`);
      error.code = json.error?.code;
      throw error;
    }
    return json;
  }

  async function waitUntilReady(containerId) {
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      const { status_code: status, status: detail } = await call('GET', containerId, { fields: 'status_code,status' });
      if (status === 'FINISHED' || status === 'PUBLISHED') return;
      if (status === 'ERROR' || status === 'EXPIRED') throw new Error(`Media container ${containerId} ${status}: ${detail ?? ''}`);
      await sleep(pollMs);
    }
    throw new Error(`Media container ${containerId} was not ready after ${maxPolls} checks.`);
  }

  async function container(params) {
    try {
      return (await call('POST', `${userId}/media`, params)).id;
    } catch (error) {
      // alt_text is a newer parameter; if this account or API version rejects it, publish without it.
      if (!params.alt_text || error.code !== 100) throw error;
      return (await call('POST', `${userId}/media`, { ...params, alt_text: undefined })).id;
    }
  }

  return {
    async account() {
      if (host.includes('facebook')) {
        // Facebook-login token: "me" is the Facebook user, so read the Instagram account directly.
        const { id, username } = await call('GET', userId, { fields: 'id,username' });
        return { user_id: id, username, account_type: 'professional' };
      }
      return call('GET', 'me', { fields: 'user_id,username,account_type' });
    },
    publishingLimit: () => call('GET', `${userId}/content_publishing_limit`, { fields: 'config,quota_usage' }),
    async refreshToken() {
      if (host.includes('facebook')) throw new Error('Facebook-login tokens are refreshed from the Meta dashboard (Generate token), not with ig_refresh_token.');
      const response = await fetchImpl(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(accessToken)}`);
      const json = await response.json();
      if (!response.ok || json.error) throw new Error(`Token refresh failed: ${json.error?.message ?? response.status}`);
      return json;
    },

    /** post: { kind, caption, media: [{ url, altText }], coverUrl, meta: { collaborators, locationId } } → { id, permalink } */
    async publish(post) {
      const [first] = post.media;
      // Collaborators and a location both widen distribution; Stories accept neither.
      const extras = {
        collaborators: post.meta?.collaborators?.length ? JSON.stringify(post.meta.collaborators) : undefined,
        location_id: post.meta?.locationId,
      };
      let creationId;
      if (post.kind === 'IMAGE') {
        creationId = await container({ image_url: first.url, caption: post.caption, alt_text: first.altText, ...extras });
      } else if (post.kind === 'STORIES') {
        creationId = await container({ media_type: 'STORIES', [looksLikeVideo(first.url) ? 'video_url' : 'image_url']: first.url });
      } else if (post.kind === 'REELS') {
        creationId = await container({ media_type: 'REELS', video_url: first.url, cover_url: post.coverUrl, caption: post.caption, share_to_feed: true, ...extras });
      } else if (post.kind === 'CAROUSEL') {
        const children = [];
        for (const item of post.media) {
          const child = await container(looksLikeVideo(item.url)
            ? { media_type: 'VIDEO', video_url: item.url, is_carousel_item: true }
            : { image_url: item.url, is_carousel_item: true, alt_text: item.altText });
          await waitUntilReady(child);
          children.push(child);
        }
        creationId = await container({ media_type: 'CAROUSEL', children: children.join(','), caption: post.caption, ...extras });
      } else {
        throw new Error(`Unsupported post kind ${post.kind}`);
      }
      await waitUntilReady(creationId);
      const { id } = await call('POST', `${userId}/media_publish`, { creation_id: creationId });
      const { permalink = null } = await call('GET', id, { fields: 'permalink' }).catch(() => ({}));
      return { id, permalink };
    },
  };
}
