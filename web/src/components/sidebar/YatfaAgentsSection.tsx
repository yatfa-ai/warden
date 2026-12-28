// yatfa agents section — the read-only "yatfa" block under HOSTS (WARDEN-2274).
// The connected person's yatfa agents, grouped by project, live from
// GET /api/yatfa/agents/stream. A row is INERT unless its agent is also a Docker
// chat Warden already discovered (matched on container_name, WARDEN-2278): then
// the SAME row is a button that opens that terminal; a RUNNING agent with no
// Docker match is a button that opens its Session pane (WARDEN-2286). An agent
// with BOTH opens the way the person chose with the "Open with" control
// (WARDEN-2313, persisted): Terminal by default. Everything here sits behind the
// `yatfaAgents` Experimental switch (ChatSidebar mounts it only while on).
//
// `YatfaAgentsView` is the pure render (state in, markup out); `YatfaAgentsSection`
// wires it to the feed hook and decides whether to show at all: only when the account
// has any agent or access has ended. The section reads the filter from the uiStore
// (WARDEN-2303, persisted by WARDEN-2307): running agents only by default, a "Show
// stopped" switch and project / type pickers.

import { ChevronDown } from 'lucide-react';
import { StatusDot } from '@/components/StatusDot';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { useYatfaAgents } from '@/lib/useYatfaAgents';
import { useSetYatfaAgentFilter, useSetYatfaOpenWith, useYatfaAgentFilter, useYatfaOpenWith } from '@/lib/uiStore';
import {
  ACCESS_ENDED_LINE,
  DEFAULT_YATFA_AGENT_FILTER,
  explainYatfaNotOpenable,
  filterYatfaGroups,
  groupYatfaProjects,
  isAccessEnded,
  isYatfaFilterActive,
  matchYatfaAgentToChat,
  pruneYatfaFilter,
  resolveYatfaOpen,
  yatfaFilterOptions,
  type MatchableChat,
  type YatfaAgentFilter,
  type YatfaAgentsState,
  type YatfaOpenWith,
} from '@/lib/yatfaAgents';

export interface YatfaAgentsViewProps {
  state: YatfaAgentsState;
  reconnecting?: boolean;
  /** The sidebar's saved chats — a yatfa agent matching one becomes a button. */
  chats?: readonly MatchableChat[];
  /**
   * Called with the matched chat's `key || id`, exactly as a Docker row's open does,
   * or — for a running agent with no Docker match — with its `yatfa-session:<id>` pane id.
   */
  onOpenChat?: (id: string) => void;
  /** What the section lists (default: running agents only, every project and type). */
  filter?: YatfaAgentFilter;
  onFilterChange?: (filter: YatfaAgentFilter) => void;
  /** Which way a click opens an agent that has both a Docker terminal and a Session pane (default: terminal). */
  openWith?: YatfaOpenWith;
  onOpenWithChange?: (openWith: YatfaOpenWith) => void;
}

const toggle = (list: readonly string[], id: string): string[] =>
  list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

/** A multi-select picker: a trigger that shows how many are chosen, a menu of checkbox rows. */
function FilterPicker({ label, testId, options, selected, onChange }: {
  label: string;
  testId: string;
  options: readonly { id: string; name: string; count: number }[];
  selected: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const chosen = options.filter((o) => selected.includes(o.id)).length;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="xs" className="min-w-0 flex-1 justify-between" data-testid={testId}>
          <span className="truncate">{chosen > 0 ? `${label} · ${chosen}` : label}</span>
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-60">
        {options.map((o) => (
          <DropdownMenuCheckboxItem
            key={o.id}
            checked={selected.includes(o.id)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={() => onChange(toggle(selected, o.id))}
            data-testid={`${testId}-option-${o.id}`}
          >
            <span className="min-w-0 flex-1 wrap-anywhere">{o.name}</span>
            <span className="flex-none text-muted-foreground">{o.count}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const OPEN_WITH_OPTIONS: readonly { value: YatfaOpenWith; label: string }[] = [
  { value: 'terminal', label: 'Terminal' },
  { value: 'session', label: 'Session' },
];

/** The two-option "Open with: Terminal | Session" control; the active option is aria-pressed. */
function OpenWithControl({ value, onChange }: { value: YatfaOpenWith; onChange: (v: YatfaOpenWith) => void }) {
  return (
    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="yatfa-open-with">
      <span>Open with</span>
      <div className="flex gap-0.5" role="group" aria-label="Open with">
        {OPEN_WITH_OPTIONS.map((o) => (
          <Button
            key={o.value}
            type="button"
            variant={value === o.value ? 'secondary' : 'ghost'}
            size="xs"
            aria-pressed={value === o.value}
            data-testid={`yatfa-open-with-${o.value}`}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** Does the section have anything to say? An account with no agent at all renders nothing; one with only stopped agents still does (the filter must stay reachable). */
function yatfaSectionVisible(state: YatfaAgentsState): boolean {
  return isAccessEnded(state) || state.projects.some((p) => p.agents.length > 0);
}

export function YatfaAgentsView({
  state,
  reconnecting = false,
  chats = [],
  onOpenChat,
  filter: savedFilter = DEFAULT_YATFA_AGENT_FILTER,
  onFilterChange = () => {},
  openWith = 'terminal',
  onOpenWithChange = () => {},
}: YatfaAgentsViewProps) {
  if (!yatfaSectionVisible(state)) return null;
  const accessEnded = isAccessEnded(state);
  const allGroups = accessEnded ? [] : groupYatfaProjects(state.projects);
  const options = yatfaFilterOptions(allGroups);
  // A saved filter (WARDEN-2307) may name a project/type that no longer exists: the
  // view works from the pruned copy, so the pickers, the "narrowed" state and the
  // empty-state rows never describe a selection nobody can see or clear.
  const filter = pruneYatfaFilter(savedFilter, options);
  const groups = filterYatfaGroups(allGroups, filter);
  const count = (gs: readonly { agents: readonly unknown[] }[]) => gs.reduce((n, g) => n + g.agents.length, 0);
  const shown = count(groups);
  const total = count(allGroups);
  // The choice only means something when a listed, running agent has both ways to open.
  const hasChoice =
    onOpenChat !== undefined &&
    groups.some((g) => g.agents.some((a) => a.running && matchYatfaAgentToChat(a, chats) !== null));
  const narrowed = filter.projects.length > 0 || filter.roles.length > 0;

  return (
    <>
      <div className="mx-2 mt-2.5 border-t border-border/50" />
      <div
        className="flex items-baseline gap-1.5 px-2.5 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-green-500"
        data-testid="yatfa-agents-header"
      >
        yatfa
        {!accessEnded && (
          <span className="ml-auto font-normal normal-case tracking-normal text-muted-foreground">
            {reconnecting ? 'reconnecting…' : shown === total ? `${total} agent${total === 1 ? '' : 's'}` : `${shown} of ${total} agent${total === 1 ? '' : 's'}`}
          </span>
        )}
      </div>
      {accessEnded ? (
        <p className="px-2.5 pb-1 text-[11.5px] text-muted-foreground" data-testid="yatfa-access-ended">
          {ACCESS_ENDED_LINE}
        </p>
      ) : (
        <div className="flex flex-col gap-0.5 px-1 pb-1">
          <div className="flex flex-col gap-1 px-1.5 pb-1" data-testid="yatfa-agents-filter">
            <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <Switch
                size="sm"
                checked={filter.showStopped}
                onCheckedChange={(showStopped) => onFilterChange({ ...filter, showStopped })}
                data-testid="yatfa-filter-show-stopped"
              />
              Show stopped
            </label>
            <div className="flex gap-1">
              <FilterPicker
                label="Projects"
                testId="yatfa-filter-projects"
                options={options.projects}
                selected={filter.projects}
                onChange={(projects) => onFilterChange({ ...filter, projects })}
              />
              <FilterPicker
                label="Types"
                testId="yatfa-filter-roles"
                options={options.roles.map((r) => ({ id: r.role, name: r.role, count: r.count }))}
                selected={filter.roles}
                onChange={(roles) => onFilterChange({ ...filter, roles })}
              />
            </div>
            {hasChoice && <OpenWithControl value={openWith} onChange={onOpenWithChange} />}
          </div>
          {shown === 0 && !narrowed && !filter.showStopped && (
            <p className="px-1.5 pb-1 text-[11.5px] text-muted-foreground" data-testid="yatfa-no-running">
              No running agents
            </p>
          )}
          {shown === 0 && isYatfaFilterActive(filter) && (
            <div className="flex items-center gap-1 px-1.5 pb-1 text-[11.5px] text-muted-foreground" data-testid="yatfa-no-match">
              <span className="min-w-0 flex-1">No agents match this filter</span>
              <Button
                type="button"
                variant="link"
                size="xs"
                data-testid="yatfa-filter-clear"
                onClick={() => onFilterChange(DEFAULT_YATFA_AGENT_FILTER)}
              >
                Clear filter
              </Button>
            </div>
          )}
          {groups.map((g) => (
            <div key={g.id ?? 'other'} className="flex flex-col" data-testid={`yatfa-project-${g.id ?? 'other'}`}>
              <div className="flex items-baseline gap-1.5 px-1.5 pt-1 text-[10.5px] font-medium text-muted-foreground">
                <span className="min-w-0 flex-1 wrap-anywhere">{g.name}</span>
                <span className="flex-none">{g.agents.length}</span>
              </div>
              {g.agents.map((a) => {
                const chat = onOpenChat ? matchYatfaAgentToChat(a, chats) : null;
                const body = (
                  <>
                    <StatusDot
                      tone={a.running ? 'green' : 'muted'}
                      variant={a.running ? 'solid' : 'ring'}
                      label={a.running ? 'running' : 'not running'}
                    />
                    <span className="min-w-0 flex-1 wrap-anywhere">{a.name}</span>
                    {a.role !== null && <span className="flex-none text-[10px] text-muted-foreground">{a.role}</span>}
                    {a.waitingForPerson && <span className="flex-none text-[10px] text-yellow-500">waiting for you</span>}
                  </>
                );
                const cls = 'flex min-w-0 items-center gap-[7px] rounded-[7px] px-1.5 py-1 text-[11.5px] text-foreground';
                const target = onOpenChat ? resolveYatfaOpen(a, chat, openWith) : null;
                return target && onOpenChat ? (
                  <button
                    key={a.id}
                    type="button"
                    title={target.kind === 'terminal' ? 'Open its terminal' : 'Open its session'}
                    className={`${cls} w-full cursor-pointer text-left hover:bg-accent`}
                    data-testid={`yatfa-agent-${a.id}`}
                    data-open-target={target.kind}
                    onClick={() => onOpenChat(target.id)}
                  >
                    {body}
                  </button>
                ) : (
                  (() => {
                    // A row that cannot open says why (WARDEN-2317) — only when it is meant
                    // to be openable at all; a read-only render (no handler) adds nothing.
                    const why = onOpenChat ? explainYatfaNotOpenable(a, target) : null;
                    return why ? (
                      <div
                        key={a.id}
                        className={`${cls} flex-wrap`}
                        title={why}
                        aria-disabled="true"
                        data-testid={`yatfa-agent-${a.id}`}
                      >
                        {body}
                        <span className="basis-full pl-[15px] text-[10px] text-muted-foreground" data-testid={`yatfa-agent-${a.id}-why`}>
                          {why}
                        </span>
                      </div>
                    ) : (
                      <div key={a.id} className={cls} data-testid={`yatfa-agent-${a.id}`}>
                        {body}
                      </div>
                    );
                  })()
                );
              })}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function YatfaAgentsSection({ chats, onOpenChat }: Pick<YatfaAgentsViewProps, 'chats' | 'onOpenChat'>) {
  const { state, reconnecting } = useYatfaAgents();
  // Persisted in the uiStore (WARDEN-2307): the choice survives a restart.
  const filter = useYatfaAgentFilter();
  const setFilter = useSetYatfaAgentFilter();
  const openWith = useYatfaOpenWith();
  const setOpenWith = useSetYatfaOpenWith();
  return (
    <YatfaAgentsView
      state={state}
      reconnecting={reconnecting}
      chats={chats}
      onOpenChat={onOpenChat}
      filter={filter}
      onFilterChange={setFilter}
      openWith={openWith}
      onOpenWithChange={setOpenWith}
    />
  );
}
