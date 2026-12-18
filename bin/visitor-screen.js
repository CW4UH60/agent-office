#!/usr/bin/env node
// visitor-screen: what runs in a visitor's terminal (see src/server/visitors.ts). A visitor is an
// agent working somewhere else (Claude in a chat, Codex on another machine) that checked in to the
// office for a desk. Its reports come in to the office and are appended to its feed, one JSON line
// each; this shows them as they arrive and passes each on to the office on /hooks/visitor, with the
// desk's own hook token, so its card and status change to what it says.
//
// Whatever someone types here (or sends with tell_worker, or a hand-off) is kept in its inbox, for
// the visitor to pick up the next time it checks in.
//
// A visitor that said it was working (or waiting on someone) and then says nothing for QUIET_MS has
// most likely stopped without saying so: its chat ended, or ran out. Its desk then goes idle with
// "No word since …" in place of a "working" nobody is doing, until it reports again.
//
// The terminal outlives the office, so this would run the code it started with for good: the office
// restarts it when it starts up on a newer copy of this script (src/server/visitor-screens.ts).
//
//   node visitor-screen.js <feed.jsonl>

import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';

const feed = process.argv[2];
if (!feed) {
  console.error('usage: visitor-screen <feed.jsonl>');
  process.exit(2);
}
const inbox = feed.replace(/\.jsonl$/, '.inbox.jsonl');
const { AGENT_OFFICE_HOOK_URL: hookUrl, AGENT_OFFICE_WORKER_ID: workerId, AGENT_OFFICE_HOOK_TOKEN: token } = process.env;

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const ICON = { working: '⚙️ ', needs_input: '✋', done: '✅', idle: '💤' };
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** How long a busy visitor may say nothing before its desk stops saying it's busy. */
const QUIET_MS = Number(process.env.AGENT_OFFICE_VISITOR_QUIET_MS) || 30 * 60_000;
/** When something was said: the time, with the day when that wasn't today. */
function since(at, now = Date.now()) {
  const day = new Date(at).toDateString() === new Date(now).toDateString() ? '' : `${new Date(at).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, `;
  return day + clock(at);
}
const say = (s) => process.stdout.write(`${s.replace(/\n/g, '\r\n')}\r\n`);

/** Passes a report on to the office; a refusal or a missing office is only said, never fatal. */
function report(r) {
  if (!hookUrl || !workerId || !token) return;
  const url = new URL(`${hookUrl}/hooks/visitor`);
  url.searchParams.set('worker', workerId);
  url.searchParams.set('event', 'report');
  const body = JSON.stringify(r);
  const req = http.request(url, { method: 'POST', timeout: 3000, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
    res.resume();
    if (res.statusCode !== 200) say(dim(`(the office didn't take that report: ${res.statusCode})`));
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end(body);
}

let name = '';
/** One report, on the screen. */
function show(r) {
  if (r.name && r.name !== name) {
    name = r.name;
    // The terminal's title: what its card is called.
    process.stdout.write(`\x1b]0;${name}\x07`);
  }
  const head = [r.status ? ICON[r.status] ?? '' : '•', r.task?.name ? bold(r.task.name) : '', r.activity ?? ''].filter(Boolean).join(' ');
  say(`${dim(clock(r.at ?? Date.now()))} ${head || dim('(an update)')}`);
  if (r.pr) say(`   🔀 ${r.pr}`);
  if (r.note) say(r.note.split('\n').map((l) => `   ${l}`).join('\n'));
}

/** What it last said about how it's doing, and when; `told` once the office has heard it went quiet. */
let last;
function heard(r) {
  const at = typeof r.at === 'number' ? r.at : Date.now();
  // Word without a status from a visitor that had gone quiet: it's back at what it was on.
  if (!r.status && last?.told) r.status = last.status;
  if (r.status) last = { at, status: r.status, activity: r.activity ?? (r.status === last?.status ? last.activity : undefined) };
  else if (last) last = { ...last, at, activity: r.activity ?? last.activity };
}
/** Busy by its own word and silent for too long, and the office not told yet. */
const quiet = (now = Date.now()) => !!last && !last.told && (last.status === 'working' || last.status === 'needs_input') && now - last.at >= QUIET_MS;
/** Gone quiet: its desk goes idle and says since when. */
function checkQuiet(now = Date.now()) {
  if (!quiet(now)) return;
  last.told = true;
  const was = last.activity ? `: last said "${last.activity}"` : '';
  const activity = `No word since ${since(last.at, now)}${was}`.slice(0, 120);
  say(dim(`💤 ${activity}. Its desk shows it idle until it checks in again.`));
  report({ at: now, status: 'idle', activity });
}

let pos = 0;
let partial = '';
/** New lines in the feed: shown, and (unless `quiet`) passed on. */
function readNew(quiet) {
  let size;
  try {
    size = statSync(feed).size;
  } catch {
    return [];
  }
  if (size < pos) {
    pos = 0;
    partial = '';
  }
  if (size === pos) return [];
  const fd = openSync(feed, 'r');
  const buf = Buffer.alloc(size - pos);
  try {
    readSync(fd, buf, 0, buf.length, pos);
  } finally {
    closeSync(fd);
  }
  pos = size;
  const text = partial + buf.toString('utf8');
  const lines = text.split('\n');
  partial = lines.pop() ?? '';
  const got = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      got.push(JSON.parse(line));
    } catch {
      // a torn or foreign line: skip it
    }
  }
  for (const r of got) {
    heard(r);
    if (quiet) continue;
    show(r);
    report(r);
  }
  return got;
}

if (!existsSync(feed)) writeFileSync(feed, '', { mode: 0o600 });
say(bold('👋 A visitor\'s desk'));
say(dim('An agent working somewhere else checked in here. What it reports shows below as it comes in.'));
say(dim('Type a message and press Enter: it gets it the next time it checks in.'));
say('');
// What it said before this screen started (the office restarted, or restarted this screen on new
// code): the last few, and where it's at. Nothing it said before is passed on again as new.
const before = readNew(true);
for (const r of before.slice(-20)) show(r);
if (before.length) {
  // Its card from everything it said: the latest of each, as of when it last said anything (never
  // now), so its quiet timeout still counts from its last real report.
  const now = Object.assign({}, ...before.map(({ note, ...rest }) => rest));
  if (last) now.at = last.at;
  // Gone quiet already: checkQuiet says so just below, and this mustn't race that back to working.
  if (quiet()) for (const k of ['status', 'activity', 'action']) delete now[k];
  if (Object.keys(now).some((k) => k !== 'at')) report(now);
}
checkQuiet();
setInterval(() => {
  readNew(false);
  checkQuiet();
}, 1000);

// Typed here: kept for the visitor. Pasted text (as the office sends prompts) is one message; Enter sends it.
let typed = '';
let pasting = false;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  let rest = chunk;
  while (rest) {
    if (rest.startsWith('\x1b[200~')) {
      pasting = true;
      rest = rest.slice(6);
      continue;
    }
    if (rest.startsWith('\x1b[201~')) {
      pasting = false;
      rest = rest.slice(6);
      continue;
    }
    const ch = rest[0];
    rest = rest.slice(1);
    if ((ch === '\r' || ch === '\n') && !pasting) {
      const text = typed.trim();
      typed = '';
      process.stdout.write('\r\n');
      if (!text) continue;
      appendFileSync(inbox, `${JSON.stringify({ at: Date.now(), text })}\n`, { mode: 0o600 });
      say(dim(`📨 Kept for the visitor: it gets this the next time it checks in.`));
    } else if (ch === '\x7f' || ch === '\b') {
      if (typed) {
        typed = typed.slice(0, -1);
        process.stdout.write('\b \b');
      }
    } else if (ch === '\x1b') {
      // An arrow key or the like: skip its whole sequence.
      const seq = /^(?:\[[0-?]*[ -/]*[@-~]|O.)/.exec(rest);
      if (seq) rest = rest.slice(seq[0].length);
    } else if (ch < ' ' && ch !== '\r' && ch !== '\n' && ch !== '\t') {
      // Ctrl-C, Ctrl-D and the rest: a visitor leaves by checking out, not from here.
    } else {
      typed += ch === '\r' ? '\n' : ch;
      process.stdout.write(ch === '\r' || ch === '\n' ? '\r\n' : ch);
    }
  }
});
