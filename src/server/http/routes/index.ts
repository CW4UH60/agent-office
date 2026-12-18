// Every HTTP route the office answers, in the order they're tried: a new route goes where it has to
// come in that order (see http/router.ts). The public ones are tried first, then the sign-in check,
// then the rest; the last one answers every path left with the client bundle, or a 404.
import type { Route } from '../router.js';
import { agentRoutes } from './agents.js';
import { authRoutes } from './auth.js';
import { accessRoutes } from './cf-access.js';
import { accessSessionRoutes } from './access-session.js';
import { fileRoutes } from './files.js';
import { githubRoutes } from './github.js';
import { machineKeyRoutes } from './machine-keys.js';
import { pageRoutes } from './pages.js';
import { searchRoutes } from './search.js';
import { serviceRoutes } from './services.js';

export const routes: readonly Route[] = [
  // Anyone.
  authRoutes.login,
  authRoutes.loginOptions,
  authRoutes.join,
  authRoutes.claimable,
  authRoutes.claim,
  authRoutes.link,
  authRoutes.logout,
  accessRoutes.visit,
  accessRoutes.lobby,
  accessSessionRoutes.state,
  accessSessionRoutes.signedIn,
  accessRoutes.denied,
  pageRoutes.health,
  pageRoutes.assets,
  pageRoutes.login,
  pageRoutes.claim,
  pageRoutes.join,
  pageRoutes.favicon,
  // Signed in.
  authRoutes.whoami,
  accessRoutes.state,
  accessRoutes.admin,
  machineKeyRoutes.list,
  machineKeyRoutes.change,
  machineKeyRoutes.cloudflare,
  agentRoutes.models,
  fileRoutes.imageNonce,
  fileRoutes.image,
  fileRoutes.whiteboardFile,
  fileRoutes.termDrop,
  fileRoutes.changedFile,
  fileRoutes.docs,
  searchRoutes.search,
  serviceRoutes.forwards,
  githubRoutes.github,
  pageRoutes.office,
  pageRoutes.lite,
  pageRoutes.bundle,
];
