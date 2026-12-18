// The page templates Cloudflare hosts for the office (deploy/cloudflare-access/, see docs/access.md):
// what Cloudflare's docs say it takes, and that they still look like the pages the office serves
// itself. Those are tested with the rest of the sign-in, in access-login.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { ACCESS_STYLE } from '../src/server/http/access-pages.js';

const dir = path.join(import.meta.dirname, '../deploy/cloudflare-access');
/** Each template, and the element of Cloudflare's it must have exactly once. */
const NEEDS: Record<string, string | undefined> = {
  'login.html': 'cf-access-authbox',
  'identity-denied.html': undefined,
  'forbidden.html': undefined,
  'interstitial.html': 'cf-access-cli-approval',
};
/** The only variables Cloudflare's docs name with their fields; a wrong one renders as nothing. */
const VARIABLES = new Set(['app_name', 'message.text', 'message.text.size', 'app.name', 'user.email', 'ray_id']);

test('every template is one this test knows', () => {
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(NEEDS).sort());
});

for (const [file, element] of Object.entries(NEEDS)) {
  test(`${file} keeps to what Cloudflare takes, and looks like the office`, () => {
    const html = readFileSync(path.join(dir, file), 'utf8');
    assert.ok(html.includes(`<style>${ACCESS_STYLE}</style>`), 'its <style> is ACCESS_STYLE (src/server/http/access-pages.ts)');
    for (const el of ['cf-access-authbox', 'cf-access-cli-approval']) {
      assert.equal(html.split(`<${el}></${el}>`).length - 1, el === element ? 1 : 0, el);
    }
    // Cloudflare's element must be there whatever the conditions around it come to.
    if (element) {
      const before = html.slice(0, html.indexOf(`<${element}>`));
      assert.equal(before.match(/{%\s*(if|for|unless|case)\b/g)?.length ?? 0, before.match(/{%\s*end(if|for|unless|case)\b/g)?.length ?? 0, 'outside any condition');
    }
    assert.doesNotMatch(html, /<(script|form|iframe|link)\b|\son\w+=|javascript:/i);
    assert.doesNotMatch(html, /{%-?\s*(include|render|layout|echo|raw)\b|\|\s*raw\b/);
    // Nothing loaded from anywhere: the office's own files are behind the sign-in.
    assert.doesNotMatch(html, /\ssrc=|url\(|https?:/i);
    for (const [, name] of html.matchAll(/{(?:{|%\s*if)\s*([\w.]+)/g)) assert.ok(VARIABLES.has(name), name);
  });
}
