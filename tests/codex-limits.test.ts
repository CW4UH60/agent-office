import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CodexLimitsReader, parseCodexLimits } from '../src/server/codex-limits.js';
import type { PlanLimits } from '../src/shared/protocol.js';

const NOW = 1_800_000_000_000;
const snap = (over: Record<string, unknown> = {}) => ({
  limitId: 'codex',
  limitName: null,
  primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1_800_100_000 },
  secondary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1_800_010_000 },
  credits: { hasCredits: false, unlimited: false, balance: '0' },
  planType: 'plus',
  rateLimitReachedType: null,
  ...over,
});

test('shows the main Codex limit shortest window first, with its plan and resets in ms', () => {
  const s = snap();
  assert.deepEqual(parseCodexLimits({ rateLimits: s, rateLimitsByLimitId: { codex: s }, ordinaryUsageAllowed: true }, NOW), {
    plan: 'plus',
    windows: [
      { label: '5h session', pct: 7, resetsAt: 1_800_010_000_000 },
      { label: 'Week', pct: 42, resetsAt: 1_800_100_000_000 },
    ],
    at: NOW,
  });
});

test('a plan with only a weekly window, spent, says so', () => {
  // The shape a ChatGPT Pro Lite account answered with once its week ran out.
  const s = snap({ planType: 'prolite', secondary: null, primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1_800_100_000 }, rateLimitReachedType: 'rate_limit_reached' });
  const limits = parseCodexLimits({ rateLimits: s, rateLimitsByLimitId: { codex: s }, ordinaryUsageAllowed: false, rateLimitUpsell: { title: 'ignored' } }, NOW);
  assert.equal(limits.blocked, true);
  assert.deepEqual(limits.windows, [{ label: 'Week', pct: 100, resetsAt: 1_800_100_000_000 }]);
});

test('other limits follow the main one, named; ones without windows are left out', () => {
  const main = snap({ secondary: null });
  const limits = parseCodexLimits(
    {
      rateLimits: main,
      rateLimitsByLimitId: {
        premium: snap({ limitId: 'premium', primary: null, secondary: null }),
        spark: snap({ limitId: 'spark', limitName: 'GPT-Spark', primary: { usedPercent: 150, windowDurationMins: 1440 }, secondary: null }),
        codex: main,
      },
    },
    NOW,
  );
  assert.deepEqual(limits.windows, [
    { label: 'Week', pct: 42, resetsAt: 1_800_100_000_000 },
    { label: 'GPT-Spark 1-day window', pct: 100 },
  ]);
  assert.equal(limits.blocked, undefined);
});

test('an answer that does not look as expected shows nothing', () => {
  for (const bad of [null, 'x', {}, { rateLimits: { primary: { usedPercent: 'lots' } } }, { rateLimits: null, rateLimitsByLimitId: null }]) {
    const limits = parseCodexLimits(bad, NOW);
    assert.deepEqual(limits.windows, []);
    assert.equal(limits.blocked, undefined);
  }
});

/** A stand-in `codex` that answers the app server's handshake and the rate-limit read. */
function fakeCodex(t: { after(fn: () => void): void }, result: unknown) {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-codex-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'codex');
  writeFileSync(
    bin,
    `#!${process.execPath}
if (process.argv[2] !== 'app-server') process.exit(2);
let buf = '', initialized = false;
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'fake' } }) + '\\n');
    else if (msg.method === 'initialized') initialized = true;
    else if (msg.method === 'account/rateLimits/read') {
      const ok = initialized && msg.params && msg.params.excludeResetCreditDetails === true;
      process.stdout.write(JSON.stringify(ok ? { id: msg.id, result: ${JSON.stringify(result)} } : { id: msg.id, error: { message: 'bad request' } }) + '\\n');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test('reads the limits from codex app-server', async (t) => {
  const s = snap({ secondary: null });
  const bin = fakeCodex(t, { rateLimits: s, rateLimitsByLimitId: { codex: s }, ordinaryUsageAllowed: true });
  const got = await new Promise<PlanLimits>((resolve) => {
    const reader = new CodexLimitsReader(bin, { ...process.env } as Record<string, string>, () => true, (limits) => {
      reader.close();
      resolve(limits);
    });
  });
  assert.equal(got.plan, 'plus');
  assert.deepEqual(got.windows, [{ label: 'Week', pct: 42, resetsAt: 1_800_100_000_000 }]);
});

test('without codex installed, nothing is ever read', () => {
  const reader = new CodexLimitsReader(null, {}, () => true, () => assert.fail('read without codex'));
  assert.deepEqual(reader.state, { windows: [], at: 0 });
  reader.refresh();
  reader.close();
});
