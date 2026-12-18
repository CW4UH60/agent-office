// Picking the job a new worker is hired for (shared/roles.ts), in the hire, ask and queue windows,
// and what a worker's job is called wherever it's named.
import './provider.css';
import './role.css';
import { ROLE_META, TASK_ROLES, isRoleChoice, roleLabel, type RoleChoice, type WorkerRole } from '../../shared/roles';
import { h } from './dom';

export interface RolePicker {
  element: HTMLElement;
  value(): RoleChoice;
}

/** "🎨 Frontend developer" for a worker with a job; nothing for a generalist. */
export const roleBadge = (role: WorkerRole | undefined): string | undefined => (role ? roleLabel(role) : undefined);

/**
 * The job picker. It opens on ✨ Match the task: the office's model reads the task and picks the job
 * for it, a project manager when it's too big for one worker.
 */
export function rolePicker(id: string): RolePicker {
  const select = h('select.provider-select', { id, 'aria-label': 'Job' }) as HTMLSelectElement;
  select.append(h('option', { value: 'auto' }, '✨ Match the task'), h('option', { value: 'general' }, '🧰 Generalist'), ...TASK_ROLES.map((r) => h('option', { value: r }, roleLabel(r))));
  const note = h('small.provider-note');
  const value = (): RoleChoice => (isRoleChoice(select.value) ? select.value : 'auto');
  const paint = () => {
    const v = value();
    note.textContent = v === 'auto' ? 'The office reads the task and picks the job for it: a project manager when it’s too big for one worker.' : v === 'general' ? 'No particular job: it takes the task as it comes.' : ROLE_META[v].skills;
  };
  select.addEventListener('change', paint);
  paint();
  return { element: h('div.role-pick', {}, h('label.provider-label', { for: id }, 'Job'), select, note), value };
}
