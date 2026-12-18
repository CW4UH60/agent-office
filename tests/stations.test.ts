import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUEUE_AGENT_DISALLOWED_TOOLS, nameStationAgents, stationBrief, stationName } from '../src/server/stations.js';
import { glabText, mrWords } from '../src/shared/forge-words.js';
import { PROMPTS } from '../src/shared/prompts.js';
import type { WorkerInfo } from '../src/shared/protocol.js';
import type { StationKind } from '../src/shared/layout.js';

const KINDS: StationKind[] = ['issues', 'pulls', 'queue'];

test('every board agent reaches the queue with office-queue, not its own curl calls', () => {
  for (const kind of KINDS) {
    const brief = stationBrief(kind);
    assert.match(brief, /office-queue list/, kind);
    assert.match(brief, /office-queue add --title "[^"]+"/, kind);
    assert.match(brief, /<<'EOF'/, `${kind}: the prompt goes in a quoted heredoc`);
    assert.match(brief, /office-queue remove <id>/, kind);
    assert.doesNotMatch(brief, /curl|\/office\/queue|AGENT_OFFICE_HOOK_TOKEN|Authorization/, kind);
    // The request is typed in right after it.
    assert.ok(brief.endsWith('The request:'), kind);
  }
});

test('the queue agent only ever queues work, however small, and says what it queued', () => {
  const brief = stationBrief('queue');
  assert.match(brief, /Queue agent/);
  assert.match(brief, /even a one-line fix/);
  assert.match(brief, /even when someone asks you to do it yourself/);
  assert.match(brief, /don't edit, create or delete files/);
  assert.match(brief, /don't run builds, tests or installs/);
  assert.match(brief, /don't write code/);
  assert.match(brief, /goes on the task queue, always/);
  assert.match(brief, /say in a few lines what you queued: each task's id and title/);
  assert.doesNotMatch(brief, /unless the person asks you for something else/);
});

test('the issues and PR agents keep their jobs, and may still be asked for something else', () => {
  const issues = stationBrief('issues');
  assert.match(issues, /Issues agent/);
  assert.match(issues, /GitHub issues with the gh CLI/);
  const pulls = stationBrief('pulls');
  assert.match(pulls, /PR agent/);
  assert.match(pulls, /gh pr diff/);
  for (const brief of [issues, pulls]) {
    assert.match(brief, /goes on the task queue, unless the person asks you for something else/);
    assert.match(brief, /say in a few lines what you did, with links/);
    assert.doesNotMatch(brief, /one-line fix/);
  }
});

test('the queue agent is launched without the file-editing tools', () => {
  assert.deepEqual(QUEUE_AGENT_DISALLOWED_TOOLS, ['Edit', 'Write', 'NotebookEdit']);
});

test('on a GitLab floor the PR agent is the MR agent: its name, its brief, and one hired before', () => {
  const gitlab = { text: (id: keyof typeof PROMPTS) => glabText(PROMPTS[id].text), agent: () => undefined, words: mrWords };
  assert.equal(stationName('pulls'), 'PR agent');
  assert.equal(stationName('pulls', gitlab), 'MR agent');
  assert.equal(stationName('issues', gitlab), 'Issues agent');
  assert.match(stationBrief('pulls', gitlab), /You're the MR agent/);
  const at = (deskId: string, name: string, kind = 'agent') => ({ deskId, name, kind }) as WorkerInfo;
  const workers = [at('station-pulls', 'PR agent'), at('station-queue', 'Queue agent'), at('desk-1', 'PR agent')];
  nameStationAgents(workers, gitlab);
  assert.deepEqual(workers.map((w) => w.name), ['MR agent', 'Queue agent', 'PR agent']);
});
