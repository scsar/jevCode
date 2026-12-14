import { get } from '@vercel/blob';

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

// useCache: false because the CDN keeps private blobs up to a month and the snapshot is overwritten in place.
export function snapshotHandler(read = get) {
  return async function GET() {
    try {
      const got = await read('snapshot.json', { access: 'private', useCache: false });
      if (!got || got.statusCode !== 200) return json(404, { error: 'no snapshot' });
      const snapshot = JSON.parse(await new Response(got.stream).text());
      return json(200, { uploadedAt: new Date(got.blob.uploadedAt).toISOString(), snapshot });
    } catch (e) {
      console.error('snapshot read failed', e);
      return json(502, { error: 'snapshot read failed' });
    }
  };
}

export const GET = snapshotHandler();
