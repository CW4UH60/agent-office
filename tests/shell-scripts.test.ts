// The deploy and install scripts can't be run here, but they can at least be read: a typo that
// stops bash parsing one would otherwise be found on a server, halfway through setting it up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const hasBash = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

/** Every tracked file that bash runs: *.sh, and anything else whose first line says so. */
function scripts(): string[] {
  const files = execFileSync('git', ['ls-files', '-z', '--', 'install.sh', 'deploy', 'bin'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  return files.filter((f) => f.endsWith('.sh') || /^#!.*\b(ba)?sh\b/.test(readFileSync(path.join(root, f), 'utf8').split('\n', 1)[0]));
}

test('every shell script parses', { skip: !hasBash || process.platform === 'win32' }, () => {
  const all = scripts();
  assert.ok(all.length >= 10, `found only ${all.length} scripts`);
  const broken: string[] = [];
  for (const f of all) {
    const r = spawnSync('bash', ['-n', f], { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) broken.push(`${f}: ${r.stderr.trim()}`);
  }
  assert.deepEqual(broken, []);
});
