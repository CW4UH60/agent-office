// Asks the office for a picture (GET /api/image). The office only answers its own page, which
// proves itself with a nonce it got from /api/image/nonce, sent in a header a link or a form on
// another site can't send (see src/server/http/routes/files.ts).

let nonce: Promise<{ header: string; nonce: string } | undefined> | undefined;

function getNonce(fresh: boolean, f: typeof fetch) {
  if (!nonce || fresh) {
    nonce = f('/api/image/nonce', { credentials: 'same-origin' })
      .then((r) => (r.ok ? (r.json() as Promise<{ header: string; nonce: string }>) : undefined))
      .catch(() => undefined);
    // A failed ask isn't kept, so the next picture asks again.
    const asked = nonce;
    void asked.then((n) => {
      if (!n && nonce === asked) nonce = undefined;
    });
  }
  return nonce;
}

/** The office fetches images for us, so a picture shows up whatever its host allows. */
export function imageUrl(url: string): string {
  return `/api/image?url=${encodeURIComponent(url)}`;
}

/** Fetches `url` through the office. A nonce from before the office restarted is renewed once. */
export async function fetchImage(url: string, f: typeof fetch = fetch): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const n = await getNonce(attempt > 0, f);
    const res = await f(imageUrl(url), { credentials: 'same-origin', headers: n ? { [n.header]: n.nonce } : {} });
    if (res.status !== 403 || attempt > 0) return res;
    const stale = await res
      .clone()
      .json()
      .then((b: { nonce?: string }) => b.nonce === 'stale')
      .catch(() => false);
    if (!stale) return res;
  }
}
