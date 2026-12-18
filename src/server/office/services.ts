import path from 'node:path';
import { childEnv, resolveCommand } from '../workers.js';
import { SignIns } from '../signins.js';
import { Secrets, viewerOf, type SecretScene } from '../secrets.js';
import { officeKeys } from '../keys/office.js';
import { RemoteFloors } from '../remote-floors.js';
import { agentProviders, configuredProvider } from '../agents.js';
import { OPERATIONS } from '../../shared/floors.js';
import { PROVIDER_META } from '../../shared/providers.js';
import { Tailnet } from '../tailnet.js';
import { Team } from '../team.js';
import { Upgrader } from '../upgrade.js';
import { Services } from '../services.js';
import { ImageProxy } from '../decor.js';
import { Ledger } from '../usage.js';
import { PlanLimitsReader } from '../limits.js';
import { CodexLimitsReader } from '../codex-limits.js';
import { TokenWatch } from '../out-of-tokens.js';
import { WorkerAccessBook } from '../worker-access.js';
import { VisitorCodes } from '../visitor-codes.js';
import { SIGN_IN_NAMES } from '../workers/types.js';
import { sendAccess } from './access.js';
import { Webhook } from '../webhook.js';
import { Machine } from '../machine.js';
import type { Floor } from '../floor.js';
import { Sky } from '../sky.js';
import { Themes } from '../theme.js';
import { Maps } from '../maps.js';
import { OfficePrompts } from '../prompts.js';
import { LeaveOnMerge } from '../leave-on-merge.js';
import { Handoffs } from '../handoffs.js';
import { HANDOFF_EVERY_MS, runHandoffs, sendHandoffs } from './handoffs.js';
import type { ServiceInfo, ServicesState } from '../../shared/protocol.js';
import type { BuildingServices, Ctx, LateServices } from './context.js';
import type { Client } from './client.js';

/** What the whole building shares, made before any floor opens: the sky, ⚙️ Settings, spend, sign-ins, limits. */
export function createServices(ctx: Ctx): BuildingServices {
  const { cfg, accounts, clients, floors } = ctx;
  // Day, night and the weather outside the windows, the same for everyone.
  const sky = new Sky({ city: cfg.city, weather: cfg.weather, realTime: cfg.realTimeSky, placeFile: path.join(cfg.dataDir, 'sky-place.json'), clockFile: path.join(cfg.dataDir, 'sky-clock.json') }, (state) => ctx.broadcast({ t: 'sky', state }));
  sky.start();
  // Halloween or Christmas all over the building, the same for everyone (⚙️ Settings). On 'auto' it
  // goes by the calendar at the office, the sky's clock.
  const themes = new Themes(cfg.dataDir, () => sky.state.utcOffset, (state) => ctx.broadcast({ t: 'theme', state }));
  themes.start();
  // What the building looks like inside: the office, the castle, or a map of your own (⚙️ Settings).
  const maps = new Maps(cfg.dataDir);
  // The prompts the office writes for workers by itself, and the worker everyone starts on (⚙️ Settings).
  const configured = configuredProvider(cfg.agentCmd);
  const prompts = new OfficePrompts(cfg.dataDir, { list: agentProviders(configured), configured }, (state) => ctx.broadcast({ t: 'prompts', state }));
  // Whether a worker whose pull request merged goes home by itself, on every floor (⚙️ Settings).
  const leaveOnMerge = new LeaveOnMerge(cfg.dataDir, (state) => ctx.broadcast({ t: 'leaveOnMerge', state }));
  // When a worker opens a pull request or finishes, another agent takes it from there (⚙️ Settings).
  // Each person sees their own rules, trust list and what waits for them.
  // An accounts file that can't be read, or lists nobody, says nothing about who has gone.
  const handoffs = new Handoffs(cfg.dataDir, () => sendHandoffs(ctx), (id) => !!ctx.accounts.unreadableFile || !ctx.accounts.any || !!ctx.accounts.get(id));
  const handoffTimer = setInterval(() => void runHandoffs(ctx).catch((err: Error) => console.error(`agent-office: hand-offs: ${err.message}`)), HANDOFF_EVERY_MS);
  handoffTimer.unref();

  // What the workers spend, all time and today, with the optional daily budget.
  const ledger = new Ledger(
    cfg.dataDir,
    { budget: cfg.budget, pauseHiring: cfg.budgetPause },
    (state) => ctx.broadcast({ t: 'usage', state }),
    ctx.toastAll,
  );

  const claudeBin = configuredProvider(cfg.agentCmd) === 'claude' ? resolveCommand(cfg.agentCmd) : resolveCommand('claude');
  // Everyone with an account runs on their own Claude, GitHub and Codex sign-ins (see signins.ts). On the
  // shared password, with no accounts, the office's own are used, as they always were.
  const signins = new SignIns(
    cfg.dataDir,
    claudeBin,
    resolveCommand('gh'),
    childEnv,
    (id) => accounts.get(id)?.role === 'admin',
    (id) => {
      for (const c of clients.values()) if (c.accountId === id && !c.out) ctx.sendTo(c, { t: 'signins', state: signins.state(id) });
      queueMicrotask(() => tokens.changed()); // signing out or in changes how their workers look
    },
    configuredProvider(cfg.agentCmd) === 'codex' ? resolveCommand(cfg.agentCmd) : resolveCommand('codex'),
  );
  // Accounts revoked from the terminal while the office was closed leave their sign-ins behind.
  if (!accounts.unreadableFile) signins.prune(new Set(accounts.state(new Set()).accounts.map((a) => a.id)));

  // The Claude plan's 5-hour and weekly limits, for the meter under the workers: the office's own
  // plan, and each account's own once it runs on a Claude sign-in of its own.
  // Taken out of the office's environment once read, so nothing it starts is handed the key.
  const secrets = new Secrets(cfg.dataDir, process.env.AGENT_OFFICE_SECRETS_KEY);
  delete process.env.AGENT_OFFICE_SECRETS_KEY;
  // Personal secrets of accounts revoked from the terminal while the office was closed go too.
  // Not when the list reads as empty with secrets still kept for someone: that's a lost accounts file,
  // and deleting can't be taken back.
  const pruneSecrets = () => {
    const ids = new Set(accounts.state(new Set()).accounts.map((a) => a.id));
    return accounts.unreadableFile || !ids.size ? 0 : secrets.forgetOwnersBut(ids);
  };
  pruneSecrets();
  const secretScene = (): SecretScene => ({
    agents: [...agentProviders(configured).map((p) => ({ id: p as string, label: PROVIDER_META[p].label })), { id: 'shell', label: 'Shells' }],
    floors: [...floors.values()].map((f) => ({ id: f.id, name: f.def.name })),
    workers: [...floors.values()].flatMap((f) =>
      f.workers.list().map((w) => ({ id: w.id, name: w.name, floor: f.id, agent: w.kind === 'shell' ? 'shell' : (w.provider ?? configured), running: w.status !== 'exited' && w.status !== 'offline', owner: f.workers.ownerOf(w.id) })),
    ),
  });
  const admins = () => [...clients.values()].filter((c) => !c.out && ctx.meOf(c.accountId).admin);
  // Everyone who may use Secrets hears of a change, each seeing their own part of it.
  const secretsChanged = () => {
    const to = [...clients.values()].flatMap((c) => {
      const who = c.out ? undefined : viewerOf(ctx.meOf(c.accountId), c.accountId);
      return who ? [{ c, who }] : [];
    });
    if (!to.length) return;
    const scene = secretScene();
    for (const { c, who } of to) ctx.sendTo(c, { t: 'secrets', state: secrets.state(scene, who) });
  };
  // A token about to run out is said once a day, while there's time to replace it: to the admins who
  // are in, or for a personal one, to its owner.
  const expiryTimer = setInterval(() => {
    const hearing = (owner?: string) => (owner ? [...clients.values()].filter((c) => !c.out && c.accountId === owner) : admins());
    for (const s of secrets.expiring(undefined, (owner) => hearing(owner).length > 0)) {
      const to = hearing(s.owner);
      const days = Math.ceil((s.expiresAt - Date.now()) / 86_400_000);
      const when = days <= 0 ? 'has run out' : days === 1 ? 'runs out tomorrow' : `runs out in ${days} days`;
      for (const c of to) ctx.sendTo(c, { t: 'toast', text: `🗝️ The secret ${s.name} ${when} — replace it in ☰ → Secrets`, level: days <= 0 ? 'error' : 'warn' });
    }
  }, 60 * 60_000);
  expiryTimer.unref();
  // An account revoked from the terminal while the office runs: its personal secrets go within the minute.
  setInterval(() => pruneSecrets() && secretsChanged(), 60_000).unref();

  const limits = new PlanLimitsReader(
    claudeBin,
    childEnv(),
    () => [...clients.values()].some((c) => limitsOf(c) === limits),
    (state) => {
      for (const c of clients.values()) if (limitsOf(c) === limits) ctx.sendTo(c, { t: 'limits', state });
      tokens.changed();
    },
  );
  // The plan of the office machine's own Codex sign-in. Someone's own (see signins-codex.ts) isn't read.
  const codexBin = configured === 'codex' ? resolveCommand(cfg.agentCmd) : resolveCommand('codex');
  const codexLimits = new CodexLimitsReader(
    codexBin,
    childEnv(),
    () => clients.size > 0,
    (state) => {
      ctx.broadcast({ t: 'codexLimits', state });
      tokens.changed();
    },
  );
  const accountLimits = new Map<string, { key: string; reader: PlanLimitsReader }>();
  /** Whose plan `c` sees: their own, on an account with its own Claude sign-in; else the office's. */
  const limitsOf = (c: Client): PlanLimitsReader => {
    const id = c.accountId;
    const key = id && signins.claudeKey(id);
    if (!id || !key) return limits;
    let a = accountLimits.get(id);
    if (a?.key !== key) {
      a?.reader.close();
      const reader = new PlanLimitsReader(
        claudeBin,
        signins.apply(id, childEnv(), [], 'claude'),
        () => [...clients.values()].some((o) => o.accountId === id),
        (state) => {
          for (const o of clients.values()) if (o.accountId === id) ctx.sendTo(o, { t: 'limits', state });
          tokens.changed();
        },
      );
      a = { key, reader };
      accountLimits.set(id, a);
    }
    return a.reader;
  };
  // Workers whose plan is spent sit daydreaming, or go on vacation: each against the plan it runs on.
  const tokens = new TokenWatch({
    floors: () => [...floors.values()].map((f) => ({ id: f.id, workers: f.workers.list() })),
    configured,
    ownerOf: (id) => ctx.workerFloor(id)?.workers.ownerOf(id),
    planOf: (provider, owner) => {
      // A worker on its hirer's own ChatGPT plan says nothing about the office's, nor the office's about it.
      if (provider === 'codex') return owner && signins.codex.ownPlan(owner) ? undefined : codexLimits.state;
      if (provider !== 'claude') return undefined;
      const key = owner && signins.claudeKey(owner);
      if (!key) return limits.state;
      // Its hirer's own plan, known while they're in the office to have it read.
      const a = accountLimits.get(owner);
      return a?.key === key ? a.reader.state : undefined;
    },
    signedOut: (w, owner) => {
      const at = owner && (w.provider ?? configured) === 'codex' ? signins.codex.signedOutAt(owner) : undefined;
      return at !== undefined && w.createdAt < at ? SIGN_IN_NAMES.codex : undefined;
    },
    send: (id, workers) => {
      const floor = floors.get(id);
      if (floor) ctx.toFloor(floor, { t: 'outOfTokens', workers });
    },
  });

  // A worker that runs as an account is its owner's until they share it (☰ → 🤝 Sharing).
  const access = new WorkerAccessBook(cfg.dataDir, (workerId) => sendAccess(ctx, workerId));

  // Slack / Discord pings for workers that need input or finish (set from ⚙️ Settings or --webhook).
  const webhook = new Webhook(cfg.dataDir, (workerId) => (workerId && ctx.workerFloor(workerId)?.def.name) || ctx.officeName, (state) => ctx.broadcast({ t: 'notify', state }));
  if (cfg.webhook !== undefined) {
    const err = webhook.set(cfg.webhook, 'the command line');
    if (err) console.error(`agent-office: --webhook: ${err}`);
  }

  // The machine's CPU and memory, for the monitor on the wall and a warning before hiring, and the
  // most workers the office runs at once, across every floor (--max-workers, or ⚙️ Settings).
  const machine = new Machine(
    cfg.dataDir,
    cfg.maxWorkers,
    () => {
      let n = 0;
      for (const f of floors.values()) n += f.workers.list().length;
      return n;
    },
    (state) => ctx.broadcast({ t: 'machine', state }),
  );
  machine.start();
  /** Queues everywhere may be waiting for room under the worker limit: let them look again. */
  const pumpQueues = (except?: Floor) => {
    if (machine.limit === undefined) return;
    // Not right now: whoever freed the seat (a queue making room for its next task) takes it first.
    setImmediate(() => {
      for (const f of floors.values()) if (f !== except) f.queue.pump();
    });
  };

  // Projects on a GitLab the office has an identity for can be floors too, cloned as that identity.
  const remotes = new RemoteFloors(ctx.building, (host) => secrets.gitlabTokens(host), path.join(cfg.dataDir, 'clones'), () => ctx.floorsChanged());

  return { sky, themes, maps, prompts, leaveOnMerge, handoffs, ledger, signins, secrets, keys: officeKeys(ctx, secrets, secretScene), remotes, secretScene, secretsChanged, limits, codexLimits, accountLimits, tokens, access, visitorCodes: new VisitorCodes(cfg.dataDir), webhook, machine, limitsOf, pumpQueues };
}

/** What's made once the floors are open: the SSH team, the tailnet, workers' web servers, pictures and upgrades. */
export function createLateServices(ctx: Ctx): LateServices {
  const { cfg, clients, floors } = ctx;
  // Workers that left while the office was down take what they were given with them. Only once
  // every floor is open, Operations too: a floor whose checkout is missing still has its workers.
  if (floors.has(OPERATIONS) && ctx.building.list().every((d) => floors.has(d.id))) ctx.secrets.forgetAllBut(new Set([...floors.values()].flatMap((f) => f.workers.list().map((w) => w.id))));
  const team = new Team(cfg.publicHost, cfg.port, cfg.tailnet);
  const tailnet = new Tailnet(cfg.tailnet);

  // Web servers the workers start, for the Services board and service tunnels (see relay.ts).
  // One scan covers every floor; each floor's board lists its own workers' servers.
  const servicesState = (floor: Floor | undefined, items: ServiceInfo[] = services.list()): ServicesState => ({
    items: floor ? items.filter((s) => floor.workers.get(s.workerId)) : [],
    port: cfg.port,
    deploy: cfg.deployScript,
    ssh: team.ssh,
    tailnet: cfg.tailnet,
  });
  const services = new Services(
    () => [...floors.values()].flatMap((f) => f.workers.owners()),
    (items) => {
      for (const c of clients.values()) ctx.sendTo(c, { t: 'services', state: servicesState(ctx.floorOf(c), items) });
      tailnet.sync(items.map((s) => s.port));
    },
  );

  const images = new ImageProxy();

  const upgrader = new Upgrader(
    (state) => ctx.broadcast({ t: 'upgrade', state }),
    () => {
      // cli.ts shuts down gracefully, leaving the workers running in their terminal host; systemd
      // (Restart=always) then starts the new version, which picks them back up.
      process.kill(process.pid, 'SIGTERM');
    },
  );
  return { team, tailnet, services, images, upgrader, servicesState };
}
