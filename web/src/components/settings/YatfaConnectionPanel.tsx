// The yatfa connection panel (WARDEN-2260), shown under the "yatfa agents" switch
// in Settings → Experimental while that switch is ON. It drives the /api/yatfa/*
// routes (src/yatfaRoutes.js); every decision about what to show lives in the pure
// yatfaConnectionView.ts.
//
// CREDENTIAL RULES: the panel only uses what the routes return. Nothing here logs
// a status or connect payload, the approval code and link are never sent to
// telemetry, and the address you type lives in this component's state and the
// POST body only.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { openExternalUrl } from '@/lib/electron';
import { readListBody } from '@/lib/api';
import {
  buildYatfaView, canOpenApproval, statusReplyAction, FEATURE_OFF_RETRY_MS, type YatfaStatus,
} from './yatfaConnectionView';

const POLL_MS = 3000;

type Reply = { ok: boolean; status: number; body: Record<string, unknown> };

// One call to a /api/yatfa route. Never throws: a network failure is a null.
async function call(method: 'GET' | 'POST', path: string, data?: unknown): Promise<Reply | null> {
  try {
    const res = await fetch(`/api/yatfa/${path}`, {
      method,
      headers: data === undefined ? undefined : { 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const body = (await readListBody(res)) as Record<string, unknown> | undefined;
    return { ok: res.ok, status: res.status, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return null;
  }
}

const messageOf = (r: Reply | null, fallback: string): string =>
  typeof r?.body.message === 'string' && r.body.message ? r.body.message : fallback;

export function YatfaConnectionPanel() {
  const [status, setStatus] = useState<YatfaStatus | null>(null);
  const [off, setOff] = useState(false); // the server said feature_off: render nothing
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);
  const opened = useRef<string | null>(null); // the code whose approval link was already opened
  const offRetries = useRef(0); // consecutive feature_off replies
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (retryTimer.current) clearTimeout(retryTimer.current);
    };
  }, []);

  // feature_off is "not yet" right after the switch is turned on (this panel mounts
  // from the optimistic config cache, before the PUT that saves it has landed), so
  // it is retried a few times; only a persistent feature_off hides the panel, and
  // then the status is cleared so polling stops.
  const refresh = useCallback(async () => {
    const r = await call('GET', 'status');
    if (!alive.current) return;
    const action = statusReplyAction(r && { ok: r.ok, status: r.status, error: r.body.error }, offRetries.current);
    if (action === 'retry') {
      offRetries.current += 1;
      if (retryTimer.current) clearTimeout(retryTimer.current);
      retryTimer.current = setTimeout(() => { void refresh(); }, FEATURE_OFF_RETRY_MS);
    } else if (action === 'off') {
      setOff(true);
      setStatus(null);
    } else if (action === 'show' && r) {
      offRetries.current = 0;
      setOff(false);
      setStatus(r.body as YatfaStatus);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const view = status ? buildYatfaView(status, now) : null;
  const polling = !off && view?.shouldPoll === true;

  // Poll ONLY while awaiting approval; the cleanup stops it on any other state and on unmount.
  useEffect(() => {
    if (!polling) return;
    const poll = setInterval(() => { void refresh(); }, POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    setNow(Date.now());
    return () => { clearInterval(poll); clearInterval(tick); };
  }, [polling, refresh]);

  // Open the approval link once per code, and only when it points at the connected origin.
  const code = view?.userCode ?? null;
  useEffect(() => {
    if (!status || !code || opened.current === code) return;
    opened.current = code;
    if (canOpenApproval(status) && status.approvalUrl) void openExternalUrl(status.approvalUrl);
  }, [status, code]);

  if (off || !view) return null;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } finally { if (alive.current) setBusy(false); }
  };

  const connect = () => run(async () => {
    setNotice(null);
    const r = await call('POST', 'connect', { address });
    if (!alive.current) return;
    if (r?.status === 404 && r.body.error === 'feature_off') { setOff(true); setStatus(null); return; }
    if (!r?.ok) setNotice(messageOf(r, 'Could not reach Warden to start connecting.'));
    else setAddress('');
    await refresh();
  });

  const cancel = () => run(async () => {
    setNotice(null);
    await call('POST', 'cancel');
    await refresh();
  });

  const check = () => run(async () => {
    setNotice(null);
    const r = await call('POST', 'check');
    if (!alive.current) return;
    setNotice(messageOf(r, r?.ok ? 'The connection is working.' : 'Could not check the connection.'));
    await refresh();
  });

  const disconnect = () => run(async () => {
    setNotice(null);
    const r = await call('POST', 'disconnect');
    if (!alive.current) return;
    if (!r?.ok) setNotice('Could not disconnect. Try again.');
    opened.current = null;
    await refresh();
  });

  const openAgain = () => {
    if (canOpenApproval(status) && status?.approvalUrl) void openExternalUrl(status.approvalUrl);
  };

  const mins = view.secondsLeft === null ? null : Math.floor(view.secondsLeft / 60);
  const secs = view.secondsLeft === null ? null : String(view.secondsLeft % 60).padStart(2, '0');

  return (
    <div className="ml-10 flex flex-col gap-2 rounded-md border border-border/60 p-3" data-testid="yatfa-connection-panel">
      <span className="text-sm font-medium" role="status">{view.headline}</span>
      {view.detail && <p className="text-xs text-muted-foreground">{view.detail}</p>}

      {view.userCode && (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Check it matches the page in your browser</span>
          <span className="font-mono text-2xl font-semibold tracking-widest select-all" aria-label="Approval code">{view.userCode}</span>
          {mins !== null && (
            <span className="text-xs text-muted-foreground">
              {view.secondsLeft === 0 ? 'This request has expired.' : `Expires in ${mins}:${secs}`}
            </span>
          )}
          {!view.buttons.openBrowser && (
            <p className="text-xs text-muted-foreground">
              The approval link does not point at this yatfa, so Warden will not open it. Do not approve it unless you recognise the page.
            </p>
          )}
        </div>
      )}

      {view.outcome && <p className="text-xs">{view.outcome.message}</p>}
      {view.storageLine && <p className="text-xs text-muted-foreground">{view.storageLine}</p>}
      {notice && <p className="text-xs" role="status">{notice}</p>}

      {view.buttons.connect && (
        <div className="flex flex-col gap-1">
          <Label htmlFor="yatfa-address">Address of your yatfa</Label>
          <div className="flex items-center gap-2">
            <Input
              id="yatfa-address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && address.trim() && !busy) void connect(); }}
              placeholder="yatfa.example.com"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
            <Button size="sm" onClick={() => { void connect(); }} disabled={busy || !address.trim()}>Connect</Button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {view.buttons.openBrowser && <Button size="sm" variant="outline" onClick={openAgain}>Open browser again</Button>}
        {view.buttons.cancel && <Button size="sm" variant="outline" onClick={() => { void cancel(); }} disabled={busy}>Cancel</Button>}
        {view.buttons.check && <Button size="sm" variant="outline" onClick={() => { void check(); }} disabled={busy}>Check</Button>}
        {view.buttons.disconnect && <Button size="sm" variant="outline" onClick={() => setConfirmDisconnect(true)} disabled={busy}>Disconnect</Button>}
      </div>

      <ConfirmDialog
        open={confirmDisconnect}
        onOpenChange={setConfirmDisconnect}
        title="Disconnect from yatfa?"
        description="Warden forgets the connection on this computer. You can connect again at any time."
        confirmLabel="Disconnect"
        destructive
        onConfirm={() => { setConfirmDisconnect(false); void disconnect(); }}
      />
    </div>
  );
}
