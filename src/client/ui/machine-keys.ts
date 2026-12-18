// Machine keys on the client (see server/machine-keys.ts and docs/access.md): Cloudflare Access
// service tokens the office makes for an agent that can't open a browser. In ☰ → 🤝 Sharing →
// Connect an agent, each person makes, lists and revokes their own; in ☰ → 🔑 Accounts, admins give
// the office its Cloudflare API token and see everyone's keys. Plain HTTP to /api/access/keys and
// /api/access/cloudflare. The API token is only ever sent, never shown; a key's secret is shown once.
import { h, timeAgo } from './dom';
import { copyButton } from './team';

interface KeyView {
  tokenId: string;
  clientId: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  expired: boolean;
  owner?: string;
}

interface CloudflareView {
  set: boolean;
  accountId?: string;
  tokenHint?: string;
  app?: { name: string; domain?: string };
  checkedAt?: number;
  by?: string;
  keys: number;
}

interface KeysState {
  on: boolean;
  ready?: boolean;
  mine?: boolean;
  max?: number;
  keys?: KeyView[];
  cloudflare?: CloudflareView;
}

const DURATION_NAMES: Record<string, string> = { '30d': '30 days', '90d': '90 days', '1y': '1 year' };

/** The keys and settings; `mine` asks for only your own keys, even as an admin. */
async function getKeys(mine: boolean): Promise<KeysState> {
  try {
    const r = await fetch(mine ? '/api/access/keys?mine=1' : '/api/access/keys', { cache: 'no-store' });
    return r.ok ? ((await r.json()) as KeysState) : { on: false };
  } catch {
    return { on: false };
  }
}

/** A change; the answer, or what went wrong. */
async function post<T>(url: string, body: Record<string, unknown>): Promise<T | string> {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = (await r.json()) as T & { error?: string };
    return r.ok ? j : (j.error ?? 'That didn’t work');
  } catch {
    return 'The office didn’t answer';
  }
}

const day = (t: number) => new Date(t).toLocaleDateString();

/** One key in a list, with Revoke (or Remove, once it ran out). */
function keyRow(k: KeyView, showOwner: boolean, revoke: (k: KeyView) => void): HTMLElement {
  const when = k.expired ? `expired ${day(k.expiresAt)}` : `made ${timeAgo(k.createdAt)}, until ${day(k.expiresAt)}`;
  return h(
    'li',
    {},
    h('span.name', {}, showOwner && k.owner ? `${k.owner}: ${k.label}` : k.label),
    h('span.keys', { title: `Client ID ${k.clientId}` }, `${k.clientId.slice(0, 12)}… · ${when}`),
    h('button.btn.danger', { type: 'button', title: k.expired ? 'It no longer works: remove it from Cloudflare and this list' : 'It stops working at once', onclick: () => revoke(k) }, k.expired ? 'Remove' : 'Revoke'),
  );
}

/** What to put on the agent's machine, for a key just made. The secret is in here, once. */
export function keyInstructions(origin: string, clientId: string, secret: string) {
  const headers = `CF-Access-Client-Id: ${clientId}\nCF-Access-Client-Secret: ${secret}`;
  const env = `export AGENT_OFFICE_URL=${origin}\nexport OFFICE_CF_CLIENT_ID=${clientId}\nexport OFFICE_CF_CLIENT_SECRET=${secret}\nnode office-visit.js join --key build-1 --from "Claude (build server)" --floor group/project --task "…"`;
  const curl = `curl ${origin}/api/visit -X POST \\\n  -H "CF-Access-Client-Id: ${clientId}" \\\n  -H "CF-Access-Client-Secret: ${secret}" \\\n  -H 'content-type: application/json' \\\n  -d '{"action":"join","key":"build-1","from":"Claude (build server)","floor":"group/project","task":"…","status":"working"}'`;
  return { headers, env, curl };
}

/** ☰ → 🤝 Sharing → Connect an agent → Make a machine key. Empty on an office not behind Access. */
export function machineKeys(): HTMLElement {
  const el = h('div.machine-keys');
  let state: KeysState = { on: false };
  let status = '';
  /** The key just made, shown once: gone when the panel is closed or another one is made. */
  let fresh: { clientId: string; secret: string; label: string } | undefined;

  const revoke = async (k: KeyView) => {
    if (!k.expired && !confirm(`Revoke “${k.label}”? Agents using it are refused at once.`)) return;
    const r = await post<{ keys: KeyView[] }>('/api/access/keys', { do: 'revoke', tokenId: k.tokenId });
    if (typeof r === 'string') status = r;
    else {
      status = '';
      state.keys = (state.keys ?? []).filter((x) => x.tokenId !== k.tokenId);
    }
    render();
  };

  const render = () => {
    el.replaceChildren();
    if (!state.on) return;
    el.append(h('label', {}, 'Make a machine key'));
    if (!state.ready) return el.append(h('p.note', {}, 'For a server, a scheduled job or a cloud agent: anything that can’t open a browser. An admin has to connect the office to Cloudflare first (☰ → 🔑 Accounts → Cloudflare API).'));
    if (!state.mine) return el.append(h('p.note', {}, 'Machine keys are for people with an account of their own here.'));
    el.append(h('p.note', {}, `For a server, a scheduled job or a cloud agent: anything that can’t open a browser. A key is a Cloudflare Access service token that checks agents in as you, and does nothing else here. Up to ${state.max ?? 5}.`));
    const label = h('input', { type: 'text', placeholder: 'Label, like “build server”', maxlength: '40', 'aria-label': 'Label', autocomplete: 'off' }) as HTMLInputElement;
    const duration = h('select', { 'aria-label': 'Lasts' }, ...['1y', '90d', '30d'].map((d) => h('option', { value: d }, DURATION_NAMES[d]))) as HTMLSelectElement;
    const make = h('button.btn.primary', { type: 'submit' }, 'Make a machine key') as HTMLButtonElement;
    const form = h('form.invite-row', {}, label, duration, make);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!label.value.trim()) return;
      make.disabled = true;
      void post<{ key: KeyView; clientId: string; clientSecret: string }>('/api/access/keys', { do: 'make', label: label.value, duration: duration.value }).then((r) => {
        if (typeof r === 'string') status = r;
        else {
          status = '';
          fresh = { clientId: r.clientId, secret: r.clientSecret, label: r.key.label };
          state.keys = [r.key, ...(state.keys ?? [])];
        }
        render();
      });
    });
    el.append(form);
    if (status) el.append(h('p.team-status.error', {}, status));
    if (fresh) {
      const { headers, env, curl } = keyInstructions(location.origin, fresh.clientId, fresh.secret);
      const block = (title: string, text: string) => [h('p.note', {}, title), h('div.cmd', {}, h('pre', {}, text), copyButton('Copy', () => text))];
      el.append(
        h(
          'div.fresh-key',
          {},
          h('p.note', {}, h('b', {}, `“${fresh.label}” is made. Copy the secret now: it’s shown this once, and the office doesn’t keep it.`)),
          ...block('Client ID', fresh.clientId),
          ...block('Client Secret', fresh.secret),
          ...block('Headers, on every request:', headers),
          ...block('With bin/office-visit.js:', env),
          ...block('Or with curl:', curl),
          h('button.btn', { type: 'button', onclick: () => ((fresh = undefined), render()) }, 'I’ve copied it'),
        ),
      );
    }
    const list = h('ul.team-list');
    for (const k of state.keys ?? []) list.append(keyRow(k, false, (x) => void revoke(x)));
    if (!state.keys?.length) list.append(h('li.empty', {}, 'No machine keys yet'));
    el.append(list);
  };

  void getKeys(true).then((s) => {
    state = s;
    render();
  });
  return el;
}

/** ☰ → 🔑 Accounts → Cloudflare API (admins): the account ID and API token, and everyone's machine keys. */
export function cloudflarePanel(): HTMLElement {
  const el = h('div.cloudflare-api');
  let state: KeysState = { on: false };
  let status = '';
  let ok = '';

  const load = async () => {
    state = await getKeys(false);
    render();
  };
  const revoke = async (k: KeyView) => {
    if (!k.expired && !confirm(`Revoke ${k.owner ?? 'their'} key “${k.label}”? Agents using it are refused at once.`)) return;
    const r = await post<{ keys: KeyView[] }>('/api/access/keys', { do: 'revoke', tokenId: k.tokenId });
    status = typeof r === 'string' ? r : '';
    ok = '';
    await load();
  };

  const render = () => {
    el.replaceChildren();
    const cf = state.cloudflare;
    if (!state.on || !cf) return;
    el.append(
      h('h4', {}, '☁️ Cloudflare API'),
      h(
        'p.note',
        {},
        'So people can make machine keys (Access service tokens) for their agents in ☰ → 🤝 Sharing. An account API token with Access: Service Tokens: Edit and Access: Apps and Policies: Edit. It’s kept sealed and never shown again; the office only touches the tokens and the one policy (“Agent Office: machine agents”) it makes.',
      ),
    );
    if (cf.set) el.append(h('p.note', {}, `Connected to ${cf.app?.name ?? '?'}${cf.app?.domain ? ` (${cf.app.domain})` : ''} · account ${cf.accountId} · token ${cf.tokenHint} · checked ${cf.checkedAt ? timeAgo(cf.checkedAt) : '?'} by ${cf.by ?? '?'}`));
    const accountId = h('input', { type: 'text', value: cf.accountId ?? '', placeholder: 'Account ID', 'aria-label': 'Cloudflare account ID', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    const token = h('input', { type: 'password', placeholder: cf.set ? `API token (${cf.tokenHint}: leave empty to keep it)` : 'API token', 'aria-label': 'Cloudflare API token', autocomplete: 'off' }) as HTMLInputElement;
    const save = h('button.btn.primary', { type: 'submit' }, cf.set ? 'Save and check' : 'Connect') as HTMLButtonElement;
    const form = h('form.invite-row', {}, accountId, token, save);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      save.disabled = true;
      const body = { do: 'save', accountId: accountId.value.trim(), token: token.value.trim() };
      token.value = '';
      void post<CloudflareView>('/api/access/cloudflare', body).then(async (r) => {
        status = typeof r === 'string' ? r : '';
        ok = typeof r === 'string' ? '' : `Connected to ${r.app?.name ?? 'the office’s application'}`;
        await load();
      });
    });
    el.append(form);
    if (cf.set && !cf.keys)
      el.append(
        h(
          'button.btn',
          {
            type: 'button',
            onclick: () =>
              void post<CloudflareView>('/api/access/cloudflare', { do: 'forget' }).then(async (r) => {
                status = typeof r === 'string' ? r : '';
                ok = '';
                await load();
              }),
          },
          'Disconnect',
        ),
      );
    if (status) el.append(h('p.team-status.error', {}, status));
    if (ok) el.append(h('p.team-status', {}, ok));
    const keys = state.keys ?? [];
    if (keys.length) {
      const list = h('ul.team-list');
      for (const k of keys) list.append(keyRow(k, true, (x) => void revoke(x)));
      el.append(h('h4', {}, 'Machine keys ', h('span.count', {}, String(keys.length))), list);
    }
  };
  void load();
  return el;
}
