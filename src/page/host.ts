import type { ApprovalAnswer, ApprovalRequest, BridgeRequest, ComponentEntry, FrameToHost, HostToFrame } from '../protocol';

/**
 * Host page: the sandboxed frame's only link to the server. It forwards the
 * component list and bridge responses from the server's event stream to the
 * frame, and the frame's calls to `POST /bridge`. It also asks the user to
 * approve calls, out of the frame's reach.
 */

const frame = document.querySelector('iframe')!;
let components: ComponentEntry[] = [];
let ready = false;

// The sandboxed frame has an opaque origin, so it can't be targeted by origin.
const toFrame = (message: HostToFrame) => frame.contentWindow?.postMessage(message, '*');

const sync = () => {
  if (ready) toFrame({ type: 'components', components });
};

// ─── Calls to the server ─────────────────────────────────────────────────────
// Sent one at a time, in order, each waiting for the server's 202, so a cancel
// can never overtake its call.

let token: string | undefined;
const post = (path: string, message: BridgeRequest | ApprovalAnswer, token: string) =>
  fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ajit-Session': token },
    body: JSON.stringify(message),
  });

let outbox: BridgeRequest[] = [];
let sending = false;

const flush = async () => {
  if (sending) return;
  sending = true;
  while (token && outbox.length) {
    const message = outbox.shift()!;
    try {
      await post('/bridge', message, token);
    } catch {
      // The event stream will reconnect and start a new session; the frame
      // hears about it then.
    }
  }
  sending = false;
};

const send = (message: BridgeRequest) => {
  outbox.push(message);
  void flush();
};

// ─── Approvals ───────────────────────────────────────────────────────────────

const dialog = document.querySelector('dialog')!;
const part = (name: string) => dialog.querySelector<HTMLElement>(`[data-part=${name}]`)!;
const allow = part('allow') as HTMLButtonElement;

/** Long enough that a click meant for the page can't land on "Allow" as the dialog appears. */
const ALLOW_DELAY_MS = 800;

let asking: string | undefined;
let allowTimer: ReturnType<typeof setTimeout> | undefined;

const showApproval = (request: ApprovalRequest | null) => {
  clearTimeout(allowTimer);
  asking = request?.id;
  if (!request) return dialog.close();

  part('name').textContent = request.name;
  part('description').textContent = request.description;
  part('reasons').textContent = request.reasons.join(' ');
  part('input').textContent = request.input ?? '';
  part('input').hidden = request.input === undefined;
  dialog.dataset.effect = request.effect;
  allow.disabled = true;
  allowTimer = setTimeout(() => (allow.disabled = false), ALLOW_DELAY_MS);
  if (!dialog.open) dialog.showModal();
  part('deny').focus();
};

const answer = (approved: boolean) => {
  if (!asking || !token) return;
  const id = asking;
  showApproval(null);
  // If this fails the session is gone, and its calls with it.
  post('/approval', { id, approved }, token).catch(() => {});
};

allow.addEventListener('click', () => answer(true));
part('deny').addEventListener('click', () => answer(false));
// However else the dialog closes, such as with Escape, it means no. The event
// arrives late, so the dialog may already be open again for another request.
dialog.addEventListener('close', () => {
  if (!dialog.open) answer(false);
});

// ─── Wiring ──────────────────────────────────────────────────────────────────

window.addEventListener('message', (event: MessageEvent<FrameToHost>) => {
  if (event.source !== frame.contentWindow) return;
  const message = event.data;
  switch (message?.type) {
    case 'ready':
      // A (re)loaded frame starts with nothing running: drop any calls left
      // over from before.
      send({ type: 'reset' });
      ready = true;
      sync();
      return;
    case 'bridge':
      send(message.message);
      return;
  }
});

// EventSource reconnects on its own. Each connection is a new session, which
// starts by sending its token and the full component list.
const events = new EventSource('/events');

events.addEventListener('session', (event) => {
  const previous = token;
  token = JSON.parse(event.data).token;
  if (previous !== undefined) {
    // The old session's calls died with it, and queued messages belong to it.
    outbox = [];
    showApproval(null);
    toFrame({ type: 'session' });
  }
  void flush();
});

events.addEventListener('components', (event) => {
  components = JSON.parse(event.data);
  sync();
});

events.addEventListener('approval', (event) => showApproval(JSON.parse(event.data)));

events.addEventListener('bridge', (event) => {
  toFrame({ type: 'bridge', message: JSON.parse(event.data) });
});
