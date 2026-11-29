// Instagram pulls media from a public URL, so each file is uploaded to a public
// Supabase Storage bucket first. Set MEDIA_BASE_URL instead if you host media yourself.
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

const CONTENT_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.mp4': 'video/mp4', '.mov': 'video/quicktime' };
const encodePath = path => path.split('/').map(encodeURIComponent).join('/');

export function createMediaHost({ supabaseUrl, serviceRoleKey, bucket = 'marketing-media', prefix = 'instagram', mediaBaseUrl, fetchImpl = fetch }) {
  if (mediaBaseUrl) {
    const root = mediaBaseUrl.replace(/\/+$/, '');
    return { ensureBucket: async () => {}, publicUrl: async relativePath => `${root}/${encodePath(relativePath)}` };
  }
  if (!supabaseUrl || !serviceRoleKey) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or MEDIA_BASE_URL) so Instagram can fetch the media.');
  const root = supabaseUrl.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${serviceRoleKey}`, apikey: serviceRoleKey };

  return {
    async ensureBucket() {
      const response = await fetchImpl(`${root}/storage/v1/bucket`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bucket, name: bucket, public: true, allowed_mime_types: Object.values(CONTENT_TYPES) }),
      });
      if (response.ok) return;
      const text = await response.text();
      if (!/already exists|duplicate/i.test(text)) throw new Error(`Could not create storage bucket "${bucket}": ${text}`);
    },
    /** Upload (upsert) a local file and return its public URL. */
    async publicUrl(relativePath, absolutePath) {
      const contentType = CONTENT_TYPES[extname(relativePath).toLowerCase()];
      if (!contentType) throw new Error(`Unsupported media type: ${relativePath}`);
      const objectPath = encodePath(`${prefix}/${relativePath}`);
      const response = await fetchImpl(`${root}/storage/v1/object/${bucket}/${objectPath}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': contentType, 'x-upsert': 'true' },
        body: await readFile(absolutePath),
      });
      if (!response.ok) throw new Error(`Upload of ${relativePath} failed: HTTP ${response.status} ${await response.text()}`);
      return `${root}/storage/v1/object/public/${bucket}/${objectPath}`;
    },
  };
}
