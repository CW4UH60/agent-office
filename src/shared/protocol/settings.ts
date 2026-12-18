// ⚙️ Settings and the building's services: notifications, the machine, upgrades, the sky, holidays, maps, prompts.

import type { CustomMap } from '../maps/index.js';
import type { PromptId } from '../prompts.js';
import type { AgentChoice, AgentEffort, AgentProvider } from './agents.js';

/**
 * The prompts the office writes for workers by itself (shared/prompts.ts) and the worker everyone
 * starts on, as set in ⚙️ Settings: the same on every floor.
 */
export interface PromptsState {
  /** Prompts someone rewrote, by id; the rest are the defaults. */
  custom: Partial<Record<PromptId, { text: string; by: string; at: number }>>;
  /**
   * What a worker starts on unless whoever starts it picks another. Unset: the agent the office was
   * started with (--agent), on its own default model.
   */
  agent?: AgentChoice & { by: string; at: number };
}

/** Where a team webhook posts: Slack and Discord get their own message format, anything else plain JSON. */
export type WebhookKind = 'slack' | 'discord' | 'other';

/** The office's Slack / Discord webhook, pinged when a worker needs input or finishes (see server/webhook.ts). */
export interface NotifyState {
  /** Never the URL itself (it lets anyone post to the channel): just where it goes. */
  webhook?: { kind: WebhookKind; hint: string; by: string; at: number };
  /** Why the last post failed, until one gets through. */
  error?: string;
  lastSentAt?: number;
}

/**
 * The office's machine (see server/machine.ts): how busy it is, for the wall monitor and a warning
 * before hiring, and the most workers the office runs at once, across every floor.
 */
export interface MachineState {
  /** Percent of every core busy, 0-100, over the last few seconds. */
  cpu: number;
  cores: number;
  /** Memory in use and in all, bytes. */
  memUsed: number;
  memTotal: number;
  /** The last few minutes, oldest first: [cpu %, memory %] a few seconds apart. */
  history: [number, number][];
  /** What makes another worker a strain right now, e.g. "memory is 93% used"; missing when nothing does. */
  pressure?: string;
  /** Workers in the office now: every floor's, shells and board agents too. */
  workers: number;
  /** The most workers the office takes; missing when there's no limit. */
  limit?: number;
  /** --max-workers: the limit can't be set any higher from the office. */
  ceiling?: number;
  /** The limit someone set in ⚙️ Settings, when there is one. */
  set?: { limit: number; by: string; at: number };
}

/** A web server a worker started (a dev server, a preview), found by the ports it listens on. */
export interface ServiceInfo {
  port: number;
  /** The address the office reaches it on, on its own machine. */
  host: string;
  pid: number;
  /** Its command line, shortened, e.g. "vite --port 5173". */
  command: string;
  /** The worker whose terminal started it. */
  workerId: string;
  /** Its working directory relative to its floor's checkout ('' is the project root). */
  cwd?: string;
  /** The <title> of its front page. */
  title?: string;
  since: number;
}

export interface ServicesState {
  items: ServiceInfo[];
  /** The office's port on its machine. Service tunnels end there and the office relays them. */
  port: number;
  /** How to run the script that deployed the office, as in TeamState. */
  deploy?: string;
  /** Where teammates tunnel to (offices deployed with deploy/aws.sh, deploy/railway.sh, deploy/fly.sh, deploy/dokploy.sh or deploy/coolify.sh), as in TeamState */
  ssh?: string;
  /** The office's name on its Tailscale network: each server is also on https://<it>:<port> there. */
  tailnet?: string;
}

export interface VersionInfo {
  sha: string;
  subject: string;
  /** ISO commit date */
  date: string;
}

/** Self-upgrade of an office installed from git by deploy/aws.sh (see server/upgrade.ts). */
export interface UpgradeState {
  /** False when the office can't upgrade itself (not installed by deploy/aws.sh). */
  available: boolean;
  current?: VersionInfo;
  /** Newest commit upstream, when it differs from current. */
  latest?: VersionInfo;
  /** New commits since current, newest first (at most 15). */
  changes?: { sha: string; subject: string }[];
  /** How many new commits there are in all ("50" means 50 or more). */
  behind?: number;
  checking?: boolean;
  checkedAt?: number;
  phase: 'idle' | 'building' | 'restarting' | 'failed';
  /** Who started the upgrade. */
  by?: string;
  error?: string;
}

export type Weather = 'clear' | 'cloudy' | 'rain' | 'storm' | 'snow' | 'fog';
export const WEATHERS: readonly Weather[] = ['clear', 'cloudy', 'rain', 'storm', 'snow', 'fog'];

/** What it's like outside the windows. The server decides it, so everyone sees the same sky. */
export interface SkyState {
  /** Where the office is, for the sun: a configured city, or a guess from the host's time zone. */
  lat: number;
  lon: number;
  /** The office's clock, in minutes east of UTC. */
  utcOffset: number;
  weather: Weather;
  /** 0–1: a drizzle to a downpour, a few flakes to a blizzard, haze to pea soup. */
  intensity: number;
  /** The city whose live forecast this is. Unset when the weather is made up or pinned. */
  city?: string;
  /** °C, from the forecast. */
  temp?: number;
  /** The sky keeps the office's real clock (--real-time-sky), instead of a whole day going by every hour. */
  realTime?: boolean;
}

/** A holiday the whole building dresses up for (see shared/theme.ts). */
export type Theme = 'halloween' | 'christmas';
/** What someone picked in ⚙️ Settings: a holiday, none, or whichever the calendar says. */
export type ThemePick = Theme | 'auto' | 'off';

/** The building's holiday theme: the same on every floor, for everyone. */
export interface ThemeState {
  pick: ThemePick;
  /** What's up right now: the pick, or for 'auto' the holiday it is at the office. Null for none. */
  active: Theme | null;
  /** Who picked it, and when. Unset for the default (auto). */
  by?: string;
  at?: number;
}

/**
 * The building's map: what every floor looks like inside (the office, the castle, or one of your
 * own), the same for everyone (see shared/maps). Custom maps come from the office's
 * .agent-office/maps/ folder, each with its whole config, or why it won't load.
 */
export interface MapState {
  pick: string;
  custom: CustomMap[];
  /** Who picked it, and when. Unset for the default (the office). */
  by?: string;
  at?: number;
}

/**
 * Whether a worker whose pull request merged goes home by itself (⚙️ Settings), for every floor:
 * once it's at rest and nobody has its terminal open, it leaves and its worktree and branch are deleted.
 */
export interface LeaveOnMergeState {
  on: boolean;
  /** Who set it, and when. Unset for the default (off). */
  by?: string;
  at?: number;
}

/**
 * When a hand-off happens: a worker opened a pull (merge) request, finished a task, or (`asked`)
 * someone's worker handed work to the rule's owner with `office-workers handoff`.
 */
export type HandoffWhen = 'pr' | 'done' | 'asked';

/**
 * Whose workers set an account's rule off: only its owner's (`mine`), anyone's, or one account's (its id).
 * Another account's go through the owner's trust list (see HandoffsState.trust).
 */
export type HandoffSource = 'mine' | 'anyone' | (string & {});

/** What the worker it's handed to does: review it, test it, or what the rule says (`text`). */
export type HandoffDo = 'review' | 'test' | 'custom';

/**
 * A hand-off rule (⚙️ Settings → Workers): when a worker on `from` (any agent, when unset) opens a
 * pull request or finishes a task, the office seats a worker on `to` with what the first one did,
 * to review or test it, or to do what `text` says. Rules are the same on every floor unless `floor`
 * names one. The workers a hand-off seats never set one off themselves.
 */
export interface HandoffRule {
  id: string;
  on: boolean;
  when: HandoffWhen;
  from?: AgentProvider;
  to: AgentProvider;
  model?: string;
  effort?: AgentEffort;
  do: HandoffDo;
  /** For `custom`: the task, with {{worker}}, {{pr}}, {{url}}, {{task}} and {{branch}} filled in. */
  text?: string;
  /** Only on this floor (its id); every floor when unset. */
  floor?: string;
  /**
   * The account the rule belongs to: whoever made it, the one that receives the work. The workers it
   * seats run on that account's sign-ins. Unset: a building-wide rule from before accounts, or made on
   * the shared password, which admins look after and whose workers run as the office.
   */
  owner?: string;
  /** For an account's rule: whose workers set it off (`mine` when unset). */
  source?: HandoffSource;
  /** Its owner's account is gone: it sets nothing off until an admin makes it theirs or the building's, or takes it away. */
  orphan?: true;
  by: string;
  at: number;
}

/** What a hand-off rule is made of, as ⚙️ Settings sends it: an `id` changes that rule. Its owner is whoever sends it. */
export type HandoffRuleInput = Omit<HandoffRule, 'id' | 'by' | 'at' | 'owner' | 'orphan'> & { id?: string };

/** What another account's worker handed over: links and a short note, all of it checked and none of it instructions. */
export interface HandoffPayload {
  /** The pull (merge) request's address, on the floor's own project. */
  pr?: string;
  branch?: string;
  /** At most 80 characters. */
  title?: string;
  /** At most 500 characters; shown as plain text, and quoted to the receiving worker as data. */
  note?: string;
}

/**
 * A hand-off from an account the receiver doesn't trust, waiting for their OK (⚙️ Settings →
 * Hand-offs). It goes after 7 days.
 */
export interface PendingHandoff extends HandoffPayload {
  id: string;
  /** The sending worker's owner: an account's id, or 'office'. */
  from: string;
  /** Their name, as it was. */
  fromName: string;
  floor: string;
  worker: { id: string; name: string };
  /** The rule it set off; none when it was handed over with no `asked` rule to take it. */
  rule?: string;
  at: number;
  expires: number;
}

/**
 * Hand-offs as one person sees them: the rules they may see (their own, the building-wide ones, and
 * every rule for admins), the accounts they trust, what waits for their OK, and everyone's names to
 * pick from. Each person gets their own.
 */
export interface HandoffsState {
  rules: HandoffRule[];
  /** Your own account's id; missing on the shared password. */
  you?: string;
  /** Account ids (or 'office') whose workers' hand-offs run without asking, and whose workers may direct yours. */
  trust?: string[];
  pending?: PendingHandoff[];
  /** Every account, by id and name only, for the trust list. */
  people?: { id: string; name: string }[];
}

/** ⚙️ Settings → Hand-offs. */
export type HandoffsClientMsg =
  /** Add a hand-off rule, or change the one with that id. */
  | { t: 'handoffs.save'; rule: HandoffRuleInput }
  /** Take a hand-off rule away. */
  | { t: 'handoffs.remove'; id: string }
  /** Trust an account (its id, or 'office'), or stop. */
  | { t: 'handoffs.trust'; account: string; on: boolean }
  /** Take a hand-off that waits for your OK: by its rule, or with the agent and task picked here. */
  | { t: 'handoffs.accept'; id: string; to?: AgentProvider; do?: 'review' | 'test' }
  | { t: 'handoffs.decline'; id: string }
  /** Admins: take over a rule whose owner's account is gone, as your own or as a building-wide one. It stays off until you turn it on. */
  | { t: 'handoffs.adopt'; id: string; as: 'mine' | 'office' };

export type SettingsClientMsg =
  /** Set the office's Slack / Discord webhook; '' removes it. */
  | { t: 'notify.webhook'; url: string }
  /** Post a test message through the webhook; the outcome comes back as a toast. */
  | { t: 'notify.test' }
  /** Admins: the most workers the office runs at once, across every floor; null takes the limit off. */
  | { t: 'machine.limit'; limit: number | null }
  | { t: 'upgrade.check' }
  | { t: 'upgrade.start' }
  /** Dress the building up for a holiday, take the decorations down ('off'), or follow the calendar ('auto'). */
  | { t: 'theme.set'; pick: ThemePick }
  /** The sky on the real clock (true), or a whole day and night every hour (false), for everyone. */
  | { t: 'sky.clock'; real: boolean }
  /** Change the building's map (see MapState), or with no map, read the custom maps' folder again. */
  | { t: 'map.set'; map?: string }
  /** Workers whose pull request merged go home by themselves (true), or wait to be sent home. */
  | { t: 'leaveOnMerge.set'; on: boolean }
  /** Rewrite one of the office's prompts (admins only); null puts the default back. */
  | { t: 'prompts.set'; id: PromptId; text: string | null }
  /** Pick the worker everyone starts on (admins only); null goes back to the office's --agent. */
  | { t: 'prompts.agent'; choice: AgentChoice | null }
  | HandoffsClientMsg;

export type SettingsServerMsg =
  | { t: 'upgrade'; state: UpgradeState }
  | { t: 'services'; state: ServicesState }
  | { t: 'notify'; state: NotifyState }
  | { t: 'machine'; state: MachineState }
  | { t: 'sky'; state: SkyState }
  | { t: 'theme'; state: ThemeState }
  | { t: 'map'; state: MapState }
  | { t: 'prompts'; state: PromptsState }
  | { t: 'leaveOnMerge'; state: LeaveOnMergeState }
  | { t: 'handoffs'; state: HandoffsState };
