export {}; // a module, so its names don't clash with the other pages' scripts

const form = document.getElementById('form') as HTMLFormElement;
const nameRow = document.getElementById('name-row') as HTMLLabelElement;
const nameInput = document.getElementById('name') as HTMLInputElement;
const nameNote = document.getElementById('name-note') as HTMLParagraphElement;
const sub = document.getElementById('sub') as HTMLParagraphElement;
const input = document.getElementById('password') as HTMLInputElement;
const error = document.getElementById('error') as HTMLParagraphElement;
const submit = document.getElementById('submit') as HTMLButtonElement;

const NAME_KEY = 'agent-office.login-name';
/** Where to go once in: the 2D view if that's where you were headed (see loginUrl in net.ts), else the office. */
const query = new URLSearchParams(location.search);
const NEXT = query.get('next') === '/lite' ? '/lite' : '/';

// A sign-in link from the office's terminal (/login#key=…): it works once, so take it out of the
// address bar and trade it for a session. The key is after the #, so it never reaches a server log.
const linkKey = new URLSearchParams(location.hash.slice(1)).get('key');
if (linkKey) {
  history.replaceState(null, '', location.pathname + location.search);
  void fetch('/api/link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: linkKey }) })
    .then(async (res) => {
      if (res.ok) return location.replace(NEXT);
      error.textContent = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'Could not sign in';
    })
    .catch(() => void (error.textContent = 'Server unreachable'));
}

/** Behind Cloudflare Access there's nothing to type: go on as who Cloudflare says you are, or pick another way in. */
function offerCloudflare(email: string) {
  const section = document.getElementById('cloudflare') as HTMLElement;
  const go = document.getElementById('cf-go') as HTMLAnchorElement;
  const out = document.getElementById('cf-out') as HTMLAnchorElement;
  const who = document.createElement('b');
  who.textContent = email;
  const asking = sub.textContent;
  if (query.has('out')) {
    sub.replaceChildren('You’re signed out of the office, but still signed in to Cloudflare as ', who, '.');
    go.textContent = 'Come back in';
    out.textContent = 'Sign out of Cloudflare too';
  } else sub.replaceChildren('You’re signed in to Cloudflare as ', who, '.');
  go.href = NEXT;
  // Back to the office's front door afterwards, where Cloudflare asks who you are again.
  out.href = `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${location.origin}/`)}`;
  document.getElementById('use-password')!.addEventListener('click', () => {
    section.hidden = true;
    form.hidden = false;
    sub.textContent = asking;
    (nameRow.hidden || nameInput.value ? input : nameInput).focus();
  });
  form.hidden = true;
  section.hidden = false;
  go.focus();
}

// Ask for a name once people have accounts; it's optional while the shared password still works.
void fetch('/api/login', { cache: 'no-store' })
  .then((r) => r.json())
  .then(({ accounts, shared, cloudflare }: { accounts: boolean; shared: boolean; cloudflare?: { email: string } }) => {
    if (accounts || !shared) askName(shared);
    // Not over a sign-in link being used, a password already being typed, or someone who came to type one.
    if (cloudflare && !linkKey && !input.value && !query.has('password')) offerCloudflare(cloudflare.email);
  })
  .catch(() => {});

function askName(shared: boolean) {
  nameRow.hidden = false;
  nameInput.required = !shared;
  nameNote.hidden = !shared;
  sub.textContent = shared ? 'Knock knock. Who is it?' : 'Knock knock. Who is it? Sign in with your own account.';
  try {
    nameInput.value = localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    // storage blocked
  }
  (nameInput.value ? input : nameInput).focus();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  error.textContent = '';
  submit.disabled = true;
  const name = nameRow.hidden ? '' : nameInput.value.trim();
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, password: input.value }),
    });
    if (res.ok) {
      try {
        localStorage.setItem(NAME_KEY, name);
      } catch {
        // storage blocked
      }
      location.href = NEXT;
      return;
    }
    const body = await res.json().catch(() => ({}));
    error.textContent = body.error ?? 'Could not sign in';
    input.select();
  } catch {
    error.textContent = 'Server unreachable';
  } finally {
    submit.disabled = false;
  }
});
