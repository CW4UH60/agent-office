// Picking what a policy's keys may do, from what the credential's provider offers. Cloudflare has some
// hundreds of permission groups, so there's a filter; one that's about zones can be kept to some of them.
import type { KeyScope, KeyScopeOption } from '../../../shared/protocol';
import { h } from '../dom';
import { groupName, joinScope, splitScope, zoneProblem } from './format';
import { field, type KeysWindow } from './pieces';

interface Pick {
  group: string;
  name: string;
  /** Its zone box, for one that's about zones. */
  zone?: HTMLInputElement;
  el: HTMLElement;
}

export function scopePicker(win: KeysWindow, credentialId: string, start: KeyScope[]) {
  let options: KeyScopeOption[] = [];
  const picks: Pick[] = [];
  const chosen = h('ul.picked');
  const none = h('p.rule-says', {}, '→ nothing yet: tick at least one below');
  const filter = h('input', { type: 'text', placeholder: 'Filter: DNS, Workers, Read…', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
  const offered = h('div.offered', { role: 'group', 'aria-label': 'Scopes it can give' });
  const status = h('p.note', { role: 'status' });
  const retry = h('button.btn', { type: 'button', hidden: true }, 'Try again');
  const boxes = new Map<string, HTMLInputElement>();

  const sync = () => {
    none.hidden = picks.length > 0;
    for (const [id, box] of boxes) box.checked = picks.some((p) => p.group === id);
  };
  const add = (group: string, name: string, zoned: boolean, zone = '', after?: Pick): Pick => {
    const box = zoned ? (h('input', { type: 'text', maxlength: 40, placeholder: 'Every zone, or one zone’s id', 'aria-label': `Zone for ${name}`, autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement) : undefined;
    if (box) box.value = zone;
    const drop = h('button.btn', { type: 'button', 'aria-label': `Remove ${name}`, title: 'Remove' }, '✕');
    const another = box ? h('button.btn', { type: 'button', title: 'The same on another zone', 'aria-label': `${name} on another zone` }, '+ zone') : null;
    const pick: Pick = { group, name, zone: box, el: h('li', {}, h('span.picked-name', { title: group }, name), box ?? null, another, drop) };
    drop.addEventListener('click', () => {
      remove(pick);
      filter.focus();
    });
    another?.addEventListener('click', () => add(group, name, true, '', pick).zone!.focus());
    if (after) {
      picks.splice(picks.indexOf(after) + 1, 0, pick);
      after.el.after(pick.el);
    } else {
      picks.push(pick);
      chosen.append(pick.el);
    }
    sync();
    return pick;
  };
  const remove = (pick: Pick) => {
    picks.splice(picks.indexOf(pick), 1);
    pick.el.remove();
    sync();
  };

  const drawFilter = () => {
    const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const o of options) {
      const row = boxes.get(o.id)!.closest('label')!;
      const fits = words.every((w) => o.name.toLowerCase().includes(w));
      row.hidden = !fits;
      if (fits) shown++;
    }
    if (options.length) status.textContent = words.length ? `${shown} of ${options.length}` : `${options.filter((o) => !o.unavailable).length} to pick from`;
  };
  filter.addEventListener('input', drawFilter);
  // Enter in here looks for a scope; it doesn't save the policy.
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });

  const drawOptions = () => {
    boxes.clear();
    offered.replaceChildren(
      ...options.map((o) => {
        const box = h('input', { type: 'checkbox', disabled: !!o.unavailable }) as HTMLInputElement;
        box.addEventListener('change', () => {
          if (box.checked) add(o.id, o.name, !!o.zones);
          else for (const p of picks.filter((p) => p.group === o.id)) remove(p);
        });
        boxes.set(o.id, box);
        return h('label', { class: o.unavailable ? 'unavailable' : '', title: o.unavailable }, box, h('span', {}, o.name), o.unavailable ? h('small', {}, 'not given out') : o.zones ? h('small', {}, 'zones') : null);
      }),
    );
    offered.hidden = !options.length;
    sync();
    drawFilter();
  };
  /** One that was saved, under its name on the list if it's still there. */
  const restore = (s: KeyScope) => {
    const { group, zone } = splitScope(s.id);
    const option = options.find((o) => o.id === group);
    add(group, option?.name ?? groupName(s), !!zone || !!option?.zones, zone);
  };
  const load = () => {
    retry.hidden = true;
    status.classList.remove('bad');
    status.textContent = 'Asking what it can give…';
    win.scopes(credentialId, (scopes, error) => {
      options = scopes;
      if (!error) {
        // What was ticked before the list came gets its names and its zone boxes from it, with what's been typed since.
        const before = picks.map((p) => ({ id: joinScope(p.group, p.zone?.value ?? ''), name: p.name }));
        const typing = picks.some((p) => p.el.contains(document.activeElement));
        if (!typing) {
          for (const p of [...picks]) remove(p);
          before.forEach(restore);
        }
      }
      drawOptions();
      if (error || !scopes.length) {
        status.textContent = error ?? 'It can’t give any scopes. Check what its token is allowed to do.';
        status.classList.add('bad');
        retry.hidden = false;
      }
    });
  };
  retry.addEventListener('click', load);
  start.forEach(restore);
  offered.hidden = true;
  sync();
  load();

  return {
    el: h('div.field', { role: 'group', 'aria-label': 'What its keys may do' }, h('span.legend', {}, 'What its keys may do'), chosen, none, field('Find a scope', filter), offered, h('div.offered-foot', {}, status, retry)),
    value: () => [...new Set(picks.map((p) => joinScope(p.group, p.zone?.value.trim().toLowerCase() ?? '')))],
    problem(): string | undefined {
      if (!picks.length) {
        filter.focus();
        return 'Tick at least one thing its keys may do';
      }
      for (const p of picks) {
        const why = zoneProblem(p.zone?.value.trim().toLowerCase() ?? '');
        if (!why) continue;
        p.zone!.focus();
        return why;
      }
      return undefined;
    },
  };
}
