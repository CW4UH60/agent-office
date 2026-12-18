// ⚙️ Settings' Hand-offs, under Workers: who takes a worker's work from there once it opens a pull
// request or finishes a task (see server/handoffs.ts). With accounts, each person has their own
// rules, a list of accounts they trust, and the hand-offs from anyone else waiting for their OK.
// What another account's worker sent is shown as plain text, never as markup.
import type { Net } from '../net';
import { store } from '../state';
import type { AgentProvider, HandoffDo, HandoffRule, HandoffWhen, PendingHandoff } from '../../shared/protocol';
import { h, timeAgo } from './dom';
import { PROVIDER_LABEL, supportedProviders } from './provider';

const WHEN_LABEL: Record<HandoffWhen, string> = { pr: 'opens a pull / merge request', done: 'finishes a task', asked: 'hands you work' };
const DO_LABEL: Record<HandoffDo, string> = { review: 'reviews it', test: 'tests it', custom: 'does what you say' };
/** The office's own workers, as the trust list names them (see server/handoff-payload.ts). */
const OFFICE = 'office';

const nameOf = (id: string | undefined) => (id === OFFICE || !id ? 'the office' : (store.handoffs.people?.find((p) => p.id === id)?.name ?? 'someone who’s gone'));

/** Whose workers set a rule off, in words. */
function sourceText(r: Pick<HandoffRule, 'owner' | 'source'>): string {
  if (!r.owner) return '';
  const src = r.source ?? 'mine';
  if (src === 'mine') return r.owner === store.handoffs.you ? 'one of your workers' : `one of ${nameOf(r.owner)}'s workers`;
  if (src === 'anyone') return "anyone's worker";
  return `one of ${nameOf(src)}'s workers`;
}

/** One rule in words: "When a Claude Code worker opens a pull / merge request, Codex reviews it". */
export function ruleText(r: Pick<HandoffRule, 'when' | 'from' | 'to' | 'model' | 'do' | 'floor'> & Partial<Pick<HandoffRule, 'owner' | 'source'>>): string {
  const to = `${PROVIDER_LABEL[r.to]}${r.model ? ` (${r.model})` : ''}`;
  const floor = r.floor ? ` · on ${store.floors.find((f) => f.id === r.floor)?.name ?? 'a floor that’s gone'}` : '';
  const whose = r.owner && r.owner !== store.handoffs.you ? ` · ${nameOf(r.owner)}'s` : '';
  if (r.when === 'asked') {
    const by = r.owner && (r.source ?? 'mine') !== 'anyone' ? ` (${r.source && r.source !== 'mine' ? nameOf(r.source) : 'yourself'})` : '';
    return `When someone${by} hands ${r.owner === store.handoffs.you ? 'you' : nameOf(r.owner)} work, ${to} ${DO_LABEL[r.do]}${floor}${whose}`;
  }
  const from = r.owner ? `${sourceText(r)}${r.from ? ` on ${PROVIDER_LABEL[r.from]}` : ''}` : r.from ? `a ${PROVIDER_LABEL[r.from]} worker` : 'any worker';
  return `When ${from} ${WHEN_LABEL[r.when]}, ${to} ${DO_LABEL[r.do]}${floor}${whose}`;
}

const select = <T extends string>(label: string, options: [T, string][], value?: T) =>
  h('select', { 'aria-label': label }, ...options.map(([v, text]) => h('option', { value: v, ...(v === value ? { selected: 'selected' } : {}) }, text))) as HTMLSelectElement;

/** Everyone else with an account, by name. */
const others = () => (store.handoffs.people ?? []).filter((p) => p.id !== store.handoffs.you);

/** A hand-off waiting for your OK: who sent what, and Accept (with an agent and a task when no rule of yours takes it) or Decline. */
function pendingRow(net: Net, p: PendingHandoff): HTMLElement {
  const floor = store.floors.find((f) => f.id === p.floor)?.name ?? 'a floor that’s gone';
  const rule = p.rule ? store.handoffs.rules.find((r) => r.id === p.rule) : undefined;
  const agents = supportedProviders(store.project);
  const to = select<AgentProvider>('Agent', agents.map((a): [AgentProvider, string] => [a, PROVIDER_LABEL[a]]), rule?.to ?? agents[0]);
  const what = select<'review' | 'test'>('Task', [['review', 'Reviews it'], ['test', 'Tests it']], rule?.do === 'test' ? 'test' : 'review');
  const accept = h('button.btn.primary', { type: 'button' }, 'Accept');
  accept.addEventListener('click', () => net.send(rule ? { t: 'handoffs.accept', id: p.id } : { t: 'handoffs.accept', id: p.id, to: to.value as AgentProvider, do: what.value as 'review' | 'test' }));
  const decline = h('button.btn', { type: 'button', onclick: () => net.send({ t: 'handoffs.decline', id: p.id }) }, 'Decline');
  // Plain text throughout: it's what someone else's worker wrote.
  const facts = [
    p.pr ? h('div', {}, 'Pull request: ', h('code', {}, p.pr)) : null,
    p.branch ? h('div', {}, 'Branch: ', h('code', {}, p.branch)) : null,
    p.title ? h('div', {}, 'Title: ', p.title) : null,
    p.note ? h('div.handoff-note', {}, p.note) : null,
  ];
  return h(
    'div.handoff-pending',
    {},
    h('div.handoff-text', { title: `Goes ${timeAgo(p.expires)}` }, `${p.fromName}'s worker ${p.worker.name} · ${floor} · ${timeAgo(p.at)}`),
    ...facts,
    h('div.seg', {}, ...(rule ? [h('span', {}, ruleText(rule))] : [to, what]), accept, decline),
  );
}

/** The setting, made by `frame` from what goes in it, and how to paint it afresh when the rules change. */
export function handoffsSetting(net: Net, frame: (body: Node[]) => HTMLElement): { section: HTMLElement; paint: () => void } {
  const waiting = h('div.handoffs');
  const list = h('div.handoffs');
  const note = h('p.setting-note');
  const form = h('div.handoff-form');
  const add = h('button.btn', { type: 'button' }, '➕ Add a hand-off');
  const trust = h('div.handoffs');
  const section = frame([waiting, list, add, form, note, trust]);

  const openForm = () => {
    const agents = supportedProviders(store.project);
    const mine = !!store.handoffs.you;
    const when = select<HandoffWhen>('When', [['pr', 'opens a pull / merge request'], ['done', 'finishes a task'], ...(mine ? [['asked', 'hands me work'] as [HandoffWhen, string]] : [])]);
    const from = select<AgentProvider | ''>('From', [['', mine ? 'on any agent' : 'Any worker'], ...agents.map((p): [AgentProvider, string] => [p, mine ? `on ${PROVIDER_LABEL[p]}` : `A ${PROVIDER_LABEL[p]} worker`])]);
    const source = select<string>('Whose workers', [['mine', 'My workers'], ['anyone', 'Anyone’s workers'], ...others().map((p): [string, string] => [p.id, `${p.name}’s workers`])]);
    const to = select<AgentProvider>('Hand to', agents.map((p): [AgentProvider, string] => [p, PROVIDER_LABEL[p]]), agents.find((p) => p === 'codex') ?? agents[0]);
    const model = h('input', { type: 'text', placeholder: 'Model (optional)', 'aria-label': 'Model', spellcheck: 'false', autocomplete: 'off' }) as HTMLInputElement;
    const what = select<HandoffDo>('Does', [['review', 'Reviews it'], ['test', 'Tests it'], ['custom', 'Does what I say…']]);
    const text = h('textarea', { rows: 4, placeholder: 'What the next worker does. {{worker}}, {{pr}}, {{url}}, {{task}} and {{branch}} are filled in.', 'aria-label': 'What the next worker does' }) as HTMLTextAreaElement;
    const floor = select<string>('Floor', [['', 'On every floor'], ...store.floors.map((f): [string, string] => [f.id, `Only on ${f.name}`])]);
    const save = h('button.btn.primary', { type: 'button' }, 'Save');
    const cancel = h('button.btn', { type: 'button' }, 'Cancel');
    const showText = () => {
      text.classList.toggle('hidden', what.value !== 'custom');
      // Work handed to you comes from a person's worker, on whatever agent: who it's from is the person.
      from.classList.toggle('hidden', when.value === 'asked');
      source.classList.toggle('hidden', !mine);
    };
    what.addEventListener('change', showText);
    when.addEventListener('change', () => {
      // Your own workers hand you work without asking; what this is for is someone else's.
      if (when.value === 'asked' && source.value === 'mine') source.value = 'anyone';
      showText();
    });
    showText();
    cancel.addEventListener('click', () => {
      form.replaceChildren();
      add.classList.remove('hidden');
    });
    save.addEventListener('click', () => {
      if (what.value === 'custom' && !text.value.trim()) return text.focus();
      net.send({
        t: 'handoffs.save',
        rule: {
          on: true,
          when: when.value as HandoffWhen,
          ...(from.value && when.value !== 'asked' ? { from: from.value as AgentProvider } : {}),
          ...(mine ? { source: source.value } : {}),
          to: to.value as AgentProvider,
          ...(model.value.trim() ? { model: model.value.trim() } : {}),
          do: what.value as HandoffDo,
          ...(what.value === 'custom' ? { text: text.value } : {}),
          ...(floor.value ? { floor: floor.value } : {}),
        },
      });
      form.replaceChildren();
      add.classList.remove('hidden');
    });
    form.replaceChildren(
      h('div.handoff-row', {}, h('span', {}, 'When'), source, from, when),
      h('div.handoff-row', {}, h('span', {}, 'hand it to'), to, model),
      h('div.handoff-row', {}, h('span', {}, 'who'), what, floor),
      text,
      h('div.seg', {}, save, cancel),
    );
    add.classList.add('hidden');
  };
  add.addEventListener('click', openForm);

  const paint = () => {
    const { rules, you, pending = [], trust: trusted = [] } = store.handoffs;
    const admin = store.me.admin;
    const mayEdit = (r: HandoffRule) => admin || (!!r.owner && r.owner === you);
    waiting.replaceChildren(...(pending.length ? [h('strong', {}, 'Waiting for your OK'), ...pending.map((p) => pendingRow(net, p))] : []));
    const remove = (r: HandoffRule) => h('button.btn', { type: 'button', title: 'Take this hand-off away', 'aria-label': 'Remove', onclick: () => net.send({ t: 'handoffs.remove', id: r.id }) }, '🗑️');
    const toggle = (r: HandoffRule) =>
      h(
        'button.btn',
        { type: 'button', role: 'switch', 'aria-checked': String(r.on), class: r.on ? 'on' : '', title: r.on ? 'Turn it off' : 'Turn it on', onclick: () => net.send({ t: 'handoffs.save', rule: { ...r, on: !r.on } }) },
        r.on ? 'On' : 'Off',
      );
    const buttons = (r: HandoffRule): HTMLElement[] => {
      if (!mayEdit(r)) return [];
      // Its owner's account is gone: it sets nothing off, and an admin says what becomes of it.
      if (r.orphan) {
        const adopt = (as: 'mine' | 'office', label: string, title: string) => h('button.btn', { type: 'button', title, onclick: () => net.send({ t: 'handoffs.adopt', id: r.id, as }) }, label);
        return [
          ...(you ? [adopt('mine', 'Make it mine', 'It becomes your rule, off until you turn it on: its workers will run on your sign-ins')] : []),
          ...(r.when !== 'asked' ? [adopt('office', 'Make it the building’s', 'It becomes a building-wide rule, off until you turn it on: its workers will run as the office')] : []),
          remove(r),
        ];
      }
      // Someone else's runs on their sign-ins: an admin can switch it off or take it away, not turn it on or rewrite it.
      const theirs = !!r.owner && r.owner !== you;
      return [...(theirs && !r.on ? [] : [toggle(r)]), remove(r)];
    };
    list.replaceChildren(
      ...rules.map((r) =>
        h(
          'div.handoff',
          { class: r.on && !r.orphan ? '' : 'off' },
          h('span.handoff-text', { title: `Added by ${r.by} ${timeAgo(r.at)}` }, ruleText(r), ...(r.orphan ? [h('strong', {}, ' · their account is gone, so this is paused: keep it or take it away')] : [])),
          ...buttons(r),
        ),
      ),
    );
    note.textContent =
      (rules.length ? '' : 'No hand-offs yet. ') +
      'When a worker opens a pull request or finishes a task, the office seats another worker with what it was asked, where its work is and what it says it did, to review or test it or do what you say, and tells the first one what it found. A hand-off fires once for each pull request or task; the workers it seats don’t set off hand-offs themselves.' +
      (you
        ? ' Your rules are yours, and their workers run on your sign-ins. From another account’s worker only links and a short note come, quoted to your worker as data; it runs by itself only when you trust that account, and otherwise waits here for your OK for a week.'
        : ' The same for everyone in the building.');
    if (!you) return void trust.replaceChildren();
    const row = (id: string, label: string) => {
      const box = h('input', { type: 'checkbox', ...(trusted.includes(id) ? { checked: 'checked' } : {}) }) as HTMLInputElement;
      box.addEventListener('change', () => net.send({ t: 'handoffs.trust', account: id, on: box.checked }));
      return h('label.handoff', {}, box, h('span.handoff-text', {}, label));
    };
    trust.replaceChildren(
      h('strong', {}, 'Accounts I trust'),
      h('p.setting-note', {}, 'Their workers’ hand-offs to you run without asking, and their workers may tell, send home or link pull requests for yours. Trust only people whose workers you’d let type into your terminal.'),
      ...others().map((p) => row(p.id, p.name)),
      row(OFFICE, 'The office: workers with no account (the shared password, visitors, building-wide hand-offs)'),
    );
  };
  paint();
  return { section, paint };
}
