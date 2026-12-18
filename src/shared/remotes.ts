// Projects that aren't on GitHub: a floor can be a project on a GitLab the office has an identity
// for (☰ → Secrets). Shared by the server, which looks the project up and clones it, and the
// elevator, which names it.

import { normalizeRepo } from './floors.js';

/** A project on another host, from what someone typed, picked or cloned. */
export interface Remote {
  /** gitlab.example.com: lower case, with its :port when it has one. */
  host: string;
  /** group/subgroup/project */
  path: string;
  /** https://gitlab.example.com/group/subgroup/project */
  url: string;
  /** What the elevator calls it: gitlab.example.com/group/subgroup/project */
  key: string;
}

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;
const SEGMENT = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}$/;
/** GitLab nests groups twenty deep at most. */
const MAX_SEGMENTS = 21;

/**
 * The project in an address: https://host/group/project, host/group/project or
 * git@host:group/project.git, with or without .git, and with whatever page of the project the
 * address goes on to. Undefined for anything else, and for github.com (see normalizeRepo), so what
 * it returns can never become a command's option or a path on the office's machine.
 */
export function normalizeRemote(value: unknown): Remote | undefined {
  if (typeof value !== 'string') return undefined;
  let s = value.trim();
  if (!s || s.length > 400 || /\s/.test(s)) return undefined;
  const ssh = /^ssh:\/\//i.test(s);
  s = s.replace(/^(?:https?|ssh):\/\//i, '').replace(/^[\w.-]+@/, '');
  // ssh's port isn't the web's.
  if (ssh) s = s.replace(/^([^/:]+):\d+\//, '$1/');
  // git@host:group/project
  else s = s.replace(/^([^/:]+):(?!\d+(?:\/|$))/, '$1/');
  // A page of the project (…/-/merge_requests/3), a query, a trailing slash.
  s = s.replace(/[?#].*$/, '').replace(/\/-\/.*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const [first, ...parts] = s.split('/');
  const host = first.toLowerCase();
  if (!HOST.test(host) || /^(?:www\.)?github\.com$/.test(host)) return undefined;
  if (parts.length < 2 || parts.length > MAX_SEGMENTS) return undefined;
  if (parts.some((p) => !SEGMENT.test(p) || p.endsWith('.') || /\.(?:git|atom)$/i.test(p))) return undefined;
  const path = parts.join('/');
  return { host, path, url: `https://${host}/${path}`, key: `${host}/${path}` };
}

export function sameRemote(a: string | undefined, b: string | undefined): boolean {
  const x = normalizeRemote(a);
  const y = normalizeRemote(b);
  return !!x && !!y && x.key.toLowerCase() === y.key.toLowerCase();
}

/** What the elevator can add from what's typed or picked: owner/name on GitHub, or host/group/project anywhere else. */
export function projectPick(value: unknown): string | undefined {
  return normalizeRepo(value) ?? normalizeRemote(value)?.key;
}

/** What a floor's project goes by in the elevator: owner/name on GitHub, host/group/project anywhere else. */
export function floorRepo(def: { repo?: string; remote?: string }): string | undefined {
  return def.repo ?? normalizeRemote(def.remote)?.key;
}

/** Where a pick is from, in the elevator's words: its host, or GitHub. */
export function siteOf(pick: string): string {
  return normalizeRepo(pick) ? 'GitHub' : (normalizeRemote(pick)?.host ?? 'GitHub');
}
