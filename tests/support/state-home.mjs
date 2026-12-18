// An office keeps its Operations floor's folder with its user's state (src/server/operations-folder.ts).
// One that a test starts gets a folder of the test's own for that, never the state of whoever runs the tests.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(tmpdir(), 'office-state-'));
process.env.XDG_STATE_HOME = home;
process.on('exit', () => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
