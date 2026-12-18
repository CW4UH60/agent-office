// The office's guide for visitors (src/server/visit-actions.ts): every visitor gets it on joining,
// and one already here gets a changed one with its next answer. The skill in plugins/ says only how
// to check in and to follow that guide.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ACTION_NAMES, actionIs, forgetGuide, GUIDE, guideFor, type VisitGuide } from '../src/server/visit-actions.js';
import { parseArgs } from '../bin/office-visit.js';

const root = path.join(import.meta.dirname, '..');

test('the guide names every action once, each with what it does, and a version of what it says', () => {
  assert.deepEqual(ACTION_NAMES, ['join', 'update', 'inbox', 'tell', 'leave', 'list', 'help']);
  assert.equal(new Set(ACTION_NAMES).size, ACTION_NAMES.length);
  for (const a of GUIDE.actions) {
    assert.ok(a.does.length > 10, a.action);
    for (const f of a.needs ?? []) assert.ok(f in a.fields, `${a.action} needs ${f}, which it doesn't describe`);
  }
  assert.match(GUIDE.version, /^[0-9a-f]{12}$/);
  assert.equal(actionIs(), 'action is join, update, inbox, tell, leave, list or help');
});

test('a visitor gets the guide on joining, then again only once it has changed', () => {
  const id = 'guide-test-1';
  assert.equal(guideFor(id, true), GUIDE, 'joining');
  assert.equal(guideFor(id), undefined, 'the next answer: nothing new');
  assert.equal(guideFor(id, true), GUIDE, 'joining again always gets it');
  const changed: VisitGuide = { ...GUIDE, version: 'changed00000' };
  assert.equal(guideFor(id, false, changed), changed, 'a new action came in: the next answer carries it');
  assert.equal(guideFor(id, false, changed), undefined);
  // One the office hasn't answered since it started (a restart) gets it once.
  assert.equal(guideFor('guide-test-2'), GUIDE);
  forgetGuide(id);
  assert.equal(guideFor(id, false, changed), changed, 'checked out and back: as new');
});

test("office-visit passes any action and field on, so the office's new ones need no new version of it", () => {
  assert.deepEqual(parseArgs(['tell', '--key', 'k1', '--to', 'Pixel', '--message=Rebase onto main']), {
    action: 'tell',
    office: undefined,
    body: { action: 'tell', key: 'k1', to: 'Pixel', message: 'Rebase onto main' },
  });
  assert.deepEqual(parseArgs(['help']), { action: 'help', office: undefined, body: { action: 'help' } });
  assert.deepEqual(parseArgs(['--help']), { action: 'usage' });
  assert.throws(() => parseArgs(['Join', '--key', 'k']), /Unknown command/);
  assert.throws(() => parseArgs(['update', '--key', 'k', '--Bad', 'x']), /Unknown option/);
  assert.throws(() => parseArgs(['update', '--key', 'k', '--action', 'leave']), /Unknown option/);
  assert.throws(() => parseArgs(['tell', '--to', 'Pixel']), /--key/);
});

test('the visit skill is one plugin, and says only how to check in', () => {
  const dir = path.join(root, 'plugins', 'agent-office-visit');
  const manifest = JSON.parse(readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')) as { name: string };
  assert.equal(manifest.name, 'agent-office-visit');
  const skill = readFileSync(path.join(dir, 'skills', 'agent-office-visit', 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\nname: "agent-office-visit"\ndescription: ".+"\n---\n/);
  assert.match(skill, /VISIT_ACTION=join/);
  assert.match(skill, /`actions`/, 'it points at the guide');
  // What the guide covers stays out of it: the inbox and list actions, and the rest that come.
  for (const a of ACTION_NAMES.filter((a) => !['join', 'update', 'leave', 'help'].includes(a))) assert.doesNotMatch(skill, new RegExp(`VISIT_ACTION=${a}\\b`), a);
});
