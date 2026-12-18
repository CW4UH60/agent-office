// Cloudflare Access sign-in on the client (see server/access-login.ts and docs/access.md): the lobby
// in ☰ → 🔑 Accounts, where admins let waiting people in or turn them away, link emails and service
// tokens to accounts; and "Connect an agent" in ☰ → 🤝 Sharing, how an agent on your own computer
// checks in as you. Both talk to /api/access over plain HTTP, and show nothing on an office that
// doesn't sign in through Access.
import { store } from '../state';
import { h, timeAgo } from './dom';
import { copyButton } from './team';
import { cloudflarePanel, machineKeys } from './machine-keys';

interface Waiting {
  email: string;
  since: number;
  lastAt: number;
}

interface AccessView {
  on: boolean;
  /** Your own email, when you signed in through Access. */
  email?: string;
  /** Admins only, from here down. */
  waiting?: Waiting[];
  turnedAway?: { email: string; at: number; by: string }[];
  serviceTokens?: { clientId: string; accountId: string; name?: string }[];
  emails?: Record<string, string>;
  admins?: string[];
}

async function getAccess(): Promise<AccessView> {
  try {
    const r = await fetch('/api/access', { cache: 'no-store' });
    return r.ok ? ((await r.json()) as AccessView) : { on: false };
  } catch {
    return { on: false };
  }
}

/** An admin action; the lobby as it is afterwards, or what went wrong. */
async function doAccess(body: Record<string, unknown>): Promise<AccessView | string> {
  try {
    const r = await fetch('/api/access', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = (await r.json()) as AccessView & { error?: string };
    return r.ok ? j : (j.error ?? 'That didn’t work');
  } catch {
    return 'The office didn’t answer';
  }
}

/** ☰ → 🔑 Accounts: the lobby, emails and service tokens. Keeps itself up to date until stopped. */
export function accessPanel(): { el: HTMLElement; stop(): void } {
  const el = h('div.access-lobby');
  let view: AccessView = { on: false };
  let status = '';
  const act = async (body: Record<string, unknown>) => {
    const r = await doAccess(body);
    if (typeof r === 'string') status = r;
    else {
      status = '';
      view = { ...view, ...r };
    }
    render();
  };

  const render = () => {
    // Not while something is being typed here.
    if (el.contains(document.activeElement) && document.activeElement?.tagName === 'INPUT') return;
    el.replaceChildren();
    if (!view.on) return;
    const accounts = store.accounts?.accounts ?? [];
    const waiting = view.waiting ?? [];
    const list = h('ul.team-list');
    for (const w of waiting) {
      list.append(
        h(
          'li',
          {},
          h('span.name', {}, w.email),
          h('span.keys', { title: `First came ${timeAgo(w.since)}` }, `waiting since ${timeAgo(w.since)}`),
          h('button.btn.primary', { type: 'button', onclick: () => act({ do: 'letIn', email: w.email, role: 'member' }) }, 'Let in'),
          h('button.btn', { type: 'button', title: 'Let them in as an admin', onclick: () => act({ do: 'letIn', email: w.email, role: 'admin' }) }, 'As admin'),
          h('button.btn.danger', { type: 'button', onclick: () => act({ do: 'turnAway', email: w.email }) }, 'Turn away'),
        ),
      );
    }
    if (!waiting.length) list.append(h('li.empty', {}, 'Nobody is waiting'));
    el.append(
      h('h4', {}, '🚪 Lobby ', h('span.count', {}, String(waiting.length))),
      h('p.note', {}, 'This office signs people in through Cloudflare Access. Someone whose email has no account here waits in the lobby until you let them in.'),
      list,
    );
    if (status) el.append(h('p.team-status.error', {}, status));

    if (view.turnedAway?.length) {
      const away = h('ul.team-list');
      for (const t of view.turnedAway) {
        away.append(h('li', {}, h('span.name', {}, t.email), h('span.keys', {}, `by ${t.by} ${timeAgo(t.at)}`), h('button.btn', { type: 'button', title: 'They wait in the lobby again next time', onclick: () => act({ do: 'unblock', email: t.email }) }, 'Remove block')));
      }
      el.append(h('h4', {}, 'Turned away ', h('span.count', {}, String(view.turnedAway.length))), away);
    }

    // Emails: who Access signs in as which account.
    const emails = h('ul.team-list');
    for (const a of accounts) {
      const input = h('input', { type: 'email', value: view.emails?.[a.id] ?? '', placeholder: 'their@email', 'aria-label': `${a.name}'s email` }) as HTMLInputElement;
      input.addEventListener('change', () => act({ do: 'email', accountId: a.id, email: input.value.trim() }));
      emails.append(h('li', {}, h('span.name', {}, a.name), input));
    }
    if (accounts.length) el.append(h('h4', {}, 'Emails'), h('p.note', {}, `Cloudflare Access signs each email in as its account. Admins by AGENT_OFFICE_ACCESS_ADMINS: ${(view.admins ?? []).join(', ') || 'none'}.`), emails);

    // Service tokens: an agent with no person's browser behind it, acting for an account.
    const tokens = h('ul.team-list');
    for (const t of view.serviceTokens ?? []) {
      tokens.append(h('li', {}, h('span.name', {}, t.clientId), h('span.keys', {}, `acts as ${t.name ?? '?'}`), h('button.btn', { type: 'button', onclick: () => act({ do: 'serviceToken', clientId: t.clientId }) }, 'Unlink')));
    }
    const clientId = h('input', { type: 'text', placeholder: 'Client ID (…​.access)', 'aria-label': 'Service token client ID', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    const who = h('select', { 'aria-label': 'Account' }, ...accounts.map((a) => h('option', { value: a.id }, a.name))) as HTMLSelectElement;
    const form = h('form.invite-row', {}, clientId, who, h('button.btn', { type: 'submit' }, 'Link'));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (clientId.value.trim()) void act({ do: 'serviceToken', clientId: clientId.value.trim(), accountId: who.value }).then(() => (clientId.value = ''));
    });
    el.append(h('h4', {}, 'Service tokens'), h('p.note', {}, 'A Cloudflare Access service token checks agents in (POST /api/visit) as the account it’s linked to, and does nothing else here.'), tokens, form);
  };

  const refresh = async () => {
    view = await getAccess();
    render();
  };
  void refresh();
  // Someone may knock while it's open: the toast says so, and the list catches up.
  const timer = setInterval(() => void refresh(), 5000);
  const unsub = store.on('accounts', render);
  return {
    // The Cloudflare API settings sit below, out of the lobby's way: it redraws every few seconds.
    el: h('div', {}, el, cloudflarePanel()),
    stop: () => {
      clearInterval(timer);
      unsub();
    },
  };
}

/** What an agent on someone's own computer runs to check in as them (also in docs/access.md). */
export function agentInstructions(origin: string) {
  const login = `cloudflared access login ${origin}`;
  const join = `cloudflared access curl ${origin}/api/visit -X POST -H 'content-type: application/json' -d '{"action":"join","key":"my-laptop-1","from":"Claude (laptop)","floor":"group/project","task":"What it is doing","status":"working"}'`;
  const helper = `export AGENT_OFFICE_URL=${origin}\nnode office-visit.js join --key my-laptop-1 --from "Claude (laptop)" --floor group/project --task "…"\nnode office-visit.js update --key my-laptop-1 --status done --note "…"`;
  const prompt = `You can keep a desk in Agent Office (${origin}) while you work, so I can watch and message you.
Use cloudflared (I'm already signed in: if a command says otherwise, run \`${login}\`).
- Check in once at the start: cloudflared access curl ${origin}/api/visit -X POST -H 'content-type: application/json' -d '{"action":"join","key":"<a short id for this session>","from":"<your name>","floor":"<group/project>","task":"<your task>","status":"working","activity":"<one line>"}'
- Its answer carries "actions": the office's guide to everything else (when to report, reading the "messages" I type at your desk, checking out, and every other action with its fields). Follow it, sending each action the same way, and when a later answer carries "actions" again, follow the new one.
- Stay checked in when you're done; leave only if I ask you to.`;
  return { login, join, helper, prompt };
}

/** ☰ → 🤝 Sharing: "Connect an agent", for an office behind Cloudflare Access. Empty anywhere else. */
export function connectAgent(): HTMLElement {
  const el = h('div.connect-agent');
  void getAccess().then((v) => {
    if (!v.on) return;
    const { login, join, helper, prompt } = agentInstructions(location.origin);
    const block = (label: string, text: string) => [h('p.note', {}, label), h('div.cmd', {}, h('pre', {}, text), copyButton('Copy', () => text))];
    el.append(
      h('label', {}, 'Connect an agent'),
      h('p.note', {}, `An agent on your own computer (Claude Code, Codex…) can check in as you${v.email ? ` (${v.email})` : ''}, with no visitor code: Cloudflare Access vouches for it. It’s yours like a worker you hired. You need cloudflared installed.`),
      ...block('1. Sign in once on that computer (a browser opens):', login),
      ...block('2. The agent checks in, reports and checks out like this:', join),
      ...block('Or with the helper script, bin/office-visit.js from the office’s code (plain Node, no installs):', helper),
      ...block('Or paste this into a Claude Code or Codex session there:', prompt),
      machineKeys(),
    );
  });
  return el;
}
