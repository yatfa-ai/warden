import { useEffect, useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { EditableContextMenu } from '@/components/ui/editable-context-menu';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { copyWithToast } from '@/lib/clipboardToast';
import { claimLatest, supersedeInFlight } from '@/lib/latestOnly';
import { fetchBounded, readErrorBody } from '@/lib/api';
import { formatTimestamp } from '@/lib/formatTimestamp';
import { useOpenPanes, useTimestampFormat } from '@/lib/uiStore';
import { useFeature } from '@/lib/appConfigHooks';
import { getFeatureUsageSampler } from '@/lib/featureUsageTelemetry';
import { parseUnsearchedPanes, formatUnsearchedPanes, type UnsearchedPane } from '@/lib/unsearchedPanes';
import { Loader2Icon, SearchIcon } from 'lucide-react';

// A pane grep hit from /api/search-pane (the default, instant leg). Renamed from
// the old `SearchResult` so the two legs read distinctly — the history leg
// (SessionSearchResult below) is a separate fetch + render path that never
// touches the pane data model.
interface PaneSearchResult {
  key: string;
  host: string;
  name: string;
  line: number;
  text: string;
  context: { before: string; after: string };
}

// A past-conversation match from /api/claude-sessions-search (the opt-in history
// leg, WARDEN-719). Shape mirrors the server response
// `{ host, sessionId, cwd, summary, snippet, mtime }` (server.js) — kept local
// (not imported from ChatSidebar) so this dialog stays self-contained against the
// endpoint contract.
interface SessionSearchResult {
  host: string;
  sessionId: string;
  cwd: string;
  summary: string;
  snippet: string;
  mtime: number;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onFocusPane: (id: string) => void;
  onJumpToMatch: (id: string, query: string) => void;
  // Open a past-conversation's read-only transcript (WARDEN-719). App lifts the
  // SessionTranscriptViewer to its OWN level because this dialog auto-closes on
  // result-click (handleResultClick calls onClose) — a viewer rendered inside the
  // dialog would unmount the instant the dialog closes. App's handler both sets
  // the viewing session and closes this dialog.
  onOpenSession: (id: string, host: string, label: string) => void;
}

// WARDEN-488: a NATIVE <button> (not a <div onClick>) is required so
// ContextMenuTrigger's `asChild` has a single child element to clone onto —
// Radix `asChild` rejects fragments/multiple children. The native button also
// gives the Enter/Space keyboard activation + screen-reader "button" role that
// the previous <div role="button" tabIndex={0} onKeyDown> hand-rolled, so the
// explicit onKeyDown handler is dropped (the browser activates the button on
// Enter/Space for free); the aria-label is carried over so the accessible name
// ("open search result in <name>") is preserved. Contained in its own component
// (not inlined in the results map) for the same reason the sibling
// WorkspaceSearchDialog's SearchResultRow is — the kit has no Command/cmdk list
// primitive to reach for instead.
function GlobalSearchResultRow({ result, onOpen }: { result: PaneSearchResult; onOpen: (r: PaneSearchResult) => void }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          aria-label={`open search result in ${result.name}`}
          onClick={() => onOpen(result)}
          className="w-full text-left mb-2 p-3 bg-muted rounded cursor-pointer hover:bg-muted/80 transition-colors"
        >
          <div className="flex justify-between items-center mb-1">
            <span className="font-medium text-sm">{result.name}</span>
            <span className="text-xs text-muted-foreground">{result.host}</span>
          </div>
          {result.context.before && <div className="text-xs text-muted-foreground mb-0.5">{result.context.before}</div>}
          <div className="text-sm font-mono">{result.text}</div>
          {result.context.after && <div className="text-xs text-muted-foreground mt-0.5">{result.context.after}</div>}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onOpen(result)}>Open</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => copyWithToast(result.text)}>Copy matched line</ContextMenuItem>
        <ContextMenuItem onSelect={() => copyWithToast(result.name)}>Copy pane name</ContextMenuItem>
        <ContextMenuItem onSelect={() => copyWithToast(result.host)}>Copy host</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

// Past-conversation result row (WARDEN-719). Reuses the pane row's
// WARDEN-488 shape (native <button> under ContextMenuTrigger asChild + a
// right-click Copy menu) but renders {summary} + {snippet} (italic, muted) +
// {host} + recency instead of {name} + {text/context}. The Copy items are
// adapted to what a session row carries ("Copy snippet" / "Copy host") — the
// pane-only "Copy matched line" / "Copy pane name" items don't apply and are
// dropped. Its own component (not inlined) for the same single-child/asChild
// reason the pane row is.
function GlobalSearchSessionRow({ result, onOpen }: { result: SessionSearchResult; onOpen: (r: SessionSearchResult) => void }) {
  // WARDEN-1342 (slice 4): the row itself subscribes — its recency label honors
  // the shared timestamp pref without GlobalSearchDialog threading it.
  const timestampFormat = useTimestampFormat();
  // Mirror OpenChatBrowserPage's history-row label fallback: summary, else
  // "cwd · host", else a generic "session" so a row is never blank.
  const label = result.summary || result.cwd || 'session';
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          aria-label={`open past conversation ${label}`}
          onClick={() => onOpen(result)}
          className="w-full text-left mb-2 p-3 bg-muted rounded cursor-pointer hover:bg-muted/80 transition-colors"
        >
          <div className="flex justify-between items-center mb-1">
            <span className="font-medium text-sm truncate">{label}</span>
            <span className="text-xs text-muted-foreground shrink-0 ml-2">{result.host}</span>
          </div>
          {result.snippet && <div className="text-xs text-muted-foreground italic">{result.snippet}</div>}
          {result.mtime ? (
            <div className="text-[10px] text-muted-foreground mt-0.5">{formatTimestamp(result.mtime, timestampFormat)}</div>
          ) : null}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onOpen(result)}>Open transcript</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => copyWithToast(result.snippet)}>Copy snippet</ContextMenuItem>
        <ContextMenuItem onSelect={() => copyWithToast(result.host)}>Copy host</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

// Cross-pane global search (the ⌕ toolbar button / Ctrl+Shift+F). WARDEN-549:
// rebuilt from a hand-rolled `fixed inset-0` overlay onto the same shadcn
// Dialog/Input/Button/ScrollArea primitives its sibling WorkspaceSearchDialog
// uses, so the two search surfaces read as one system (WARDEN-68 "no raw HTML").
// The pane-result data model and the WARDEN-488 right-click row are unchanged —
// only the shell and the error handling were rebuilt.
//
// `onClose` (the existing prop wired at App.tsx) is mapped to the shadcn Dialog's
// `onOpenChange` internally so App.tsx needs no change.
export function GlobalSearchDialog({ open, onClose, onFocusPane, onJumpToMatch, onOpenSession }: Props) {
  const openPanes = useOpenPanes();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PaneSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Opt-in "Past conversations" leg (WARDEN-719). Dialog-local React state — NOT
  // persisted via /api/config (the WARDEN-115 config-driven-feature trap: a pref
  // must be wired DEFAULTS→GET→frontend→PUT→guard end-to-end or it silently
  // no-ops; dialog-local state is the trap-free default). Defaults OFF so the
  // history fetch never fires and behavior is byte-for-byte identical to today.
  const [includeSessionsChecked, setIncludeSessions] = useState(false);
  // WARDEN-2226: the past-conversations leg belongs to the Claude session resume
  // experimental feature. With it off the checkbox is not rendered and the leg can
  // never run (so /api/claude-sessions-search is never called), whatever the
  // dialog-local state says.
  const claudeResumeOn = useFeature('claudeResume');
  const includeSessions = claudeResumeOn && includeSessionsChecked;
  const [sessionResults, setSessionResults] = useState<SessionSearchResult[]>([]);
  const [sessionSearching, setSessionSearching] = useState(false);
  // WARDEN-1938: hosts the server could not search, when the fleet's answer is
  // PARTIAL. Empty = fully reachable = byte-identical rendering to before this
  // key existed (the server omits `unreachableHosts` on a healthy response).
  const [sessionUnreachableHosts, setSessionUnreachableHosts] = useState<string[]>([]);
  // WARDEN-1945: panes the server could not capture (so NOT searched) when the
  // pane leg's answer is PARTIAL. Empty = fully searched = rendering identical to
  // before the key existed (the server omits `unsearchedPanes` when healthy).
  const [unsearchedPanes, setUnsearchedPanes] = useState<UnsearchedPane[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  // WARDEN-1049: generation counter for doSearch (the PANE leg). The session leg
  // below is a debounced effect and keeps its own `cancelled` flag — an effect has
  // a cleanup to hang one on; this event handler does not, so its sequencing lives
  // in a ref that survives across invocations instead.
  const searchGen = useRef(0);

  // Reset everything when the dialog closes — including `error`, so a stale
  // failure message from a previous open doesn't linger (mirrors the sibling).
  // The opt-in history leg resets here too: the toggle returns to OFF (its
  // default) and any in-flight/stale session results drop, so each open is a
  // clean slate identical to the toggle-OFF baseline.
  useEffect(() => {
    if (!open) {
      // WARDEN-1049: supersede the in-flight pane search FIRST — otherwise it
      // resolves after these clears and repopulates `results`, so the next open
      // renders the previous session's hits under an empty query box.
      supersedeInFlight(searchGen);
      setQuery('');
      setResults([]);
      setError(null);
      setIncludeSessions(false);
      setSessionResults([]);
      setSessionSearching(false);
      setSessionUnreachableHosts([]);
      setUnsearchedPanes([]);
      // A superseded pane response no longer runs doSearch's `finally`, so the
      // pane spinner is cleared here (the session leg already resets its own
      // above) — otherwise closing mid-search leaves the dialog stuck "searching".
      setSearching(false);
    }
  }, [open]);

  // Focus the query input when the dialog opens — React-controlled via ref, not
  // a DOM query, and Radix's own open-auto-focus is disabled so they don't race
  // (mirrors the sibling and the WARDEN-68 file-path entry dialog pattern).
  useEffect(() => {
    if (open) {
      // WARDEN-1479 — the feature-adoption seed: opening global search is one
      // use of the capability (counts only; closed-set literal).
      getFeatureUsageSampler().sampler.recordFeatureUse('global-search');
      inputRef.current?.focus();
    }
  }, [open]);

  const doSearch = async () => {
    const q = query.trim();
    if (!q) return;
    // WARDEN-1049: claim the newest generation; every write below is gated on
    // still holding it. A response that has been overtaken by a newer search, or
    // that lands after the dialog closed, writes NOTHING.
    const isLatest = claimLatest(searchGen);
    setSearching(true);
    setError(null);
    setUnsearchedPanes([]);
    try {
      // WARDEN-1144: bounded — gates `searching`. `claimLatest` supersedes a
      // STALE result; it cannot end an unsettled wait, so the newest search's own
      // stall still held the spinner. One-shot (Enter) → the defaults.
      const res = await fetchBounded(`/api/search-pane?query=${encodeURIComponent(q)}&panes=${openPanes.join(',')}`);
      // Parsed BEFORE the ok-gate BY DESIGN: /api/search-pane returns some
      // failures at HTTP 200 with an `error` field, so the gate below reads
      // `data.error` alongside `res.ok`. Leg gating lives in `readErrorBody`.
      const data = await readErrorBody(res);
      if (!isLatest()) return;
      // fetch resolves on HTTP errors, so check res.ok AND data.error —
      // otherwise a real failure collapses into a fake "No results found" (the
      // WARDEN-89 silent-error trap). Mirrors WorkspaceSearchDialog's doSearch.
      if (!res.ok || data.error) {
        setError(data.error || 'Search failed');
        setResults([]);
        setUnsearchedPanes([]);
      } else {
        setResults(Array.isArray(data.results) ? data.results : []);
        setUnsearchedPanes(parseUnsearchedPanes(data.unsearchedPanes));
      }
    } catch (e) {
      if (!isLatest()) return;
      setError(e instanceof Error ? e.message : 'Search failed');
      setResults([]);
      setUnsearchedPanes([]);
    } finally {
      // Guarded like every other write: a superseded response that clears the
      // spinner turns off the indicator for the search still running behind it.
      if (isLatest()) setSearching(false);
    }
  };

  // Opt-in "Past conversations" leg (WARDEN-719) — a SECOND, independent fetch
  // over /api/claude-sessions-search (the fleet-wide content search shipped in
  // WARDEN-161, otherwise reachable only from the Open-Chat browser). Mirrors
  // OpenChatBrowserPage's debounced session-search effect: 300ms debounce, a
  // `cancelled` flag so a stale fetch can't write into a newer query, and stale
  // results cleared immediately so old snippets never render under the new query.
  // The two legs are independent fetches with independent state — pane results
  // (from doSearch, fired on Enter) are never blocked by this slower SSH fan-out.
  //
  // WARDEN-89 (silent-error discipline): unlike OpenChatBrowserPage (which
  // swallows failures into a console.error), this dialog already has an error
  // banner, so a total failure (all hosts down / a server 500) surfaces via
  // setError rather than collapsing into a fake "No results found". A PER-HOST
  // outage is a different, lesser event: since WARDEN-1938 the server discloses
  // it additively (`unreachableHosts`) while still returning 200 + the reachable
  // hosts' rows, so this banner keeps firing only on a true request-level failure
  // and the partial case is annotated in the group header below instead.
  useEffect(() => {
    // When opted out (the default) or the query is empty, never hit the endpoint
    // — behavior identical to today (no extra requests, no regression).
    if (!includeSessions) { setSessionResults([]); setSessionSearching(false); setSessionUnreachableHosts([]); return; }
    const q = query.trim();
    if (!q) { setSessionResults([]); setSessionSearching(false); setSessionUnreachableHosts([]); return; }
    setSessionSearching(true);
    setSessionResults([]);
    setSessionUnreachableHosts([]);
    let cancelled = false;
    const t = setTimeout(async () => {
      setError(null); // fresh attempt — clear any prior banner (mirrors doSearch)
      try {
        // WARDEN-1144: bounded — gates `sessionSearching`.
        const res = await fetchBounded(`/api/claude-sessions-search?q=${encodeURIComponent(q)}`);
        // Parsed before the ok-gate, same soft-error-at-200 rationale as doSearch.
        const data = await readErrorBody(res);
        if (!res.ok || data.error) {
          if (!cancelled) { setError(data.error || 'Session search failed'); setSessionResults([]); setSessionUnreachableHosts([]); }
        } else {
          // WARDEN-1938: the same success branch already parses the whole body, so
          // the additive `unreachableHosts` key is reachable here without touching
          // the error path — a partial fleet stays a SUCCESS, annotated, never the
          // destructive banner.
          if (!cancelled) {
            setSessionResults(Array.isArray(data.results) ? data.results : []);
            setSessionUnreachableHosts(Array.isArray(data.unreachableHosts)
              ? data.unreachableHosts.filter((h): h is string => typeof h === 'string')
              : []);
          }
        }
      } catch (e) {
        if (!cancelled) { setError(e instanceof Error ? e.message : 'Session search failed'); setSessionResults([]); setSessionUnreachableHosts([]); }
      } finally {
        if (!cancelled) setSessionSearching(false);
      }
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query, includeSessions]);

  const handleResultClick = (result: PaneSearchResult) => {
    onFocusPane(result.key);
    onJumpToMatch(result.key, query);
    onClose();
  };

  // A past-conversation click opens the read-only transcript. Unlike a pane click
  // this does NOT call onClose() itself: App's onOpenSession handler both sets
  // the (App-level) viewing session and closes this dialog, so the transcript
  // viewer — rendered at App level, not in here — survives the dialog closing.
  //
  // Arg-order contract (WARDEN-719 QA): onOpenSession is (id, host, label). The
  // id MUST be the sessionId (a UUID-shape /\w-/ value) and host MUST be the host
  // label (e.g. "(local)"), because SessionTranscriptViewer fetches
  // /api/claude-session?id=&host= and the server's id guard (/^[\w-]+$/, server.js)
  // rejects "(local)" (its parens are non-\w) with 400 "invalid session id". An
  // earlier build swapped these two and every transcript body showed that error.
  // session-view.test.js locks the id=(local) → 400 case so a re-swap can't pass.
  const handleSessionClick = (result: SessionSearchResult) => {
    onOpenSession(result.sessionId, result.host, result.summary || result.cwd || 'session');
  };

  // Derived visibility for the session group. `showSessionGroup` hides the empty
  // "Past conversations" header until there's a query to search for (the checkbox
  // label already signals the leg is armed). `sessionsShowing` suppresses the pane
  // "No results found" line when the session leg has matches or is still loading,
  // so a populated/loading session group isn't contradicted by a stale "No results
  // found" above it. When the toggle is OFF both are false → pane path unchanged.
  const hasQuery = !!query.trim();
  const showSessionGroup = includeSessions && hasQuery;
  const sessionsShowing = showSessionGroup && (sessionResults.length > 0 || sessionSearching);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-2xl" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SearchIcon className="w-4 h-4" />
            Search across panes
          </DialogTitle>
          <DialogDescription>
            Search text in every open pane — click a result to focus its pane and jump to the match.
          </DialogDescription>
        </DialogHeader>

        {/* WARDEN-1049: Enter is gated on `searching` exactly like the Button's
            `disabled` below — the input is auto-focused on open, so Enter is the
            primary way this dialog is fired and an ungated one walked around the
            one-search-at-a-time rule the Button already implements. */}
        <div className="flex items-center gap-2">
          <EditableContextMenu>
            <Input
              ref={inputRef}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setError(null); if (!e.target.value.trim()) setUnsearchedPanes([]); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !searching) doSearch(); }}
              placeholder="Search across all panes..."
            />
          </EditableContextMenu>
          <Button onClick={doSearch} disabled={searching || !query.trim()}>
            {searching ? <Loader2Icon className="w-4 h-4 animate-spin" /> : 'Search'}
          </Button>
        </div>

        {/* Opt-in "Past conversations" leg (WARDEN-719). The shadcn Checkbox +
            Label primitives (WARDEN-68 — no raw <input type=checkbox>). Defaults
            OFF; dialog-local state, reset on close — never persisted (WARDEN-115). */}
        {claudeResumeOn && (
          <div className="flex items-center gap-2">
            <Checkbox
              id="global-search-include-sessions"
              checked={includeSessions}
              onCheckedChange={(checked) => setIncludeSessions(checked === true)}
            />
            <Label htmlFor="global-search-include-sessions" className="text-xs text-muted-foreground cursor-pointer">
              Also search past conversations — fleet-wide, slower
            </Label>
          </div>
        )}

        {error && <p className="text-xs text-destructive">{error}</p>}

        {/* vh-sized scroll region like the sibling WorkspaceSearchDialog, so the
            region flexes with the viewport instead of a fixed pixel height. */}
        <ScrollArea className="h-[40vh] w-full rounded-md border">
          <div className="p-2">
            {/* WARDEN-1945: partial pane search — a small non-destructive note (never
                the error banner: a partial search is a partial SUCCESS), and the
                "No results found" line below is suppressed while it stands, since
                the unsearched panes may hold the match. */}
            {!searching && !error && unsearchedPanes.length > 0 && (
              <div className="text-[11px] text-amber-600 dark:text-amber-500 px-1 pb-1">
                Partial — could not search: {formatUnsearchedPanes(unsearchedPanes)}
              </div>
            )}
            {results.length === 0 && !searching && !error && !sessionsShowing && unsearchedPanes.length === 0 && (
              <div className="text-muted-foreground text-center py-8 text-sm">
                {query.trim() ? 'No results found' : 'Enter a query to search across open panes'}
              </div>
            )}
            {results.map((r, idx) => (
              <GlobalSearchResultRow key={`${r.key}-${idx}`} result={r} onOpen={handleResultClick} />
            ))}

            {/* "Past conversations" group (WARDEN-719). Only rendered when opted in
                AND there's a query — when the toggle is OFF (or the query empty)
                this whole block is absent and the dialog is byte-for-byte today's
                pane-only search. Its own header + spinner (mirrors
                OpenChatBrowserPage's "searching session content…" row) so partial
                history results stream in without blocking pane results. */}
            {showSessionGroup && (
              <div className="mt-3 border-t pt-2">
                <div className="flex items-center gap-1.5 px-1 pb-1 text-[11px] font-medium text-muted-foreground">
                  {sessionSearching ? (
                    <Loader2Icon className="w-3 h-3 animate-spin" />
                  ) : (
                    <SearchIcon className="w-3 h-3" />
                  )}
                  <span>Past conversations</span>
                  {sessionSearching && (
                    <span className="font-normal text-muted-foreground/70">searching session content…</span>
                  )}
                </div>
                {/* WARDEN-1938: the partial-fleet note — its own small, non-destructive
                    line (never the error banner: a partial search is a partial SUCCESS).
                    Only when the search has finished AND the server named hosts it could
                    not search; absent when the fleet is fully reachable, so the group
                    renders byte-identically to before in the healthy case. */}
                {!sessionSearching && sessionUnreachableHosts.length > 0 && (
                  <div className="text-[11px] text-amber-600 dark:text-amber-500 px-1 pb-1">
                    Partial — unreachable: {sessionUnreachableHosts.join(', ')}
                  </div>
                )}
                {!sessionSearching && sessionResults.length === 0 && !error && query.trim() && sessionUnreachableHosts.length === 0 && (
                  <div className="text-xs text-muted-foreground px-1 py-1">No past conversations matched</div>
                )}
                {sessionResults.map((s, idx) => (
                  <GlobalSearchSessionRow
                    key={`${s.host}:${s.sessionId}-${idx}`}
                    result={s}
                    onOpen={handleSessionClick}
                  />
                ))}
              </div>
            )}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
