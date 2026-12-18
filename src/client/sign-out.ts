// Signing out of the office: only a sign-out the office answered with success counts. Anything else
// (refused, an error, or no answer at all) may have left the session good, so the page stays put
// and says so, rather than going to the sign-in page looking signed out while it isn't.

export const SIGN_OUT_FAILED = "Couldn't sign out. Reload the page and try again.";

export interface SignOutDeps {
  fetch: (url: string, init: RequestInit) => Promise<{ ok: boolean }>;
  /** Goes to the signed-out sign-in page. */
  leave: () => void;
  /** Tells the person it didn't work. */
  fail: (text: string) => void;
}

/** Asks the office to sign out; true (and gone) only when it answered with success. */
export async function signOut(deps: SignOutDeps): Promise<boolean> {
  let ok = false;
  try {
    const res = await deps.fetch('/api/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    ok = res?.ok === true;
  } catch {
    ok = false;
  }
  if (!ok) {
    deps.fail(SIGN_OUT_FAILED);
    return false;
  }
  deps.leave();
  return true;
}
