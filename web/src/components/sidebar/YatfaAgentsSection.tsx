// yatfa agents section — the read-only "yatfa" block under HOSTS (WARDEN-2274).
// The connected person's yatfa agents, grouped by project, live from
// GET /api/yatfa/agents/stream. Rows are INERT: no click, no open action, no
// context menu — opening one is a later ticket. Everything here sits behind the
// `yatfaAgents` Experimental switch (ChatSidebar mounts it only while on).
//
// `YatfaAgentsView` is the pure render (state in, markup out); `YatfaAgentsSection`
// wires it to the feed hook and decides whether to show at all: only when the list
// is non-empty or access has ended.

import { StatusDot } from '@/components/StatusDot';
import { useYatfaAgents } from '@/lib/useYatfaAgents';
import {
  ACCESS_ENDED_LINE,
  groupYatfaProjects,
  isAccessEnded,
  type YatfaAgentsState,
} from '@/lib/yatfaAgents';

export interface YatfaAgentsViewProps {
  state: YatfaAgentsState;
  reconnecting?: boolean;
}

/** Does the section have anything to say? Empty-and-fine renders nothing. */
function yatfaSectionVisible(state: YatfaAgentsState): boolean {
  return isAccessEnded(state) || state.projects.some((p) => p.agents.length > 0);
}

export function YatfaAgentsView({ state, reconnecting = false }: YatfaAgentsViewProps) {
  if (!yatfaSectionVisible(state)) return null;
  const accessEnded = isAccessEnded(state);
  const groups = accessEnded ? [] : groupYatfaProjects(state.projects);
  const total = groups.reduce((n, g) => n + g.agents.length, 0);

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
            {reconnecting ? 'reconnecting…' : `${total} agent${total === 1 ? '' : 's'}`}
          </span>
        )}
      </div>
      {accessEnded ? (
        <p className="px-2.5 pb-1 text-[11.5px] text-muted-foreground" data-testid="yatfa-access-ended">
          {ACCESS_ENDED_LINE}
        </p>
      ) : (
        <div className="flex flex-col gap-0.5 px-1 pb-1">
          {groups.map((g) => (
            <div key={g.id ?? 'other'} className="flex flex-col" data-testid={`yatfa-project-${g.id ?? 'other'}`}>
              <div className="flex items-baseline gap-1.5 px-1.5 pt-1 text-[10.5px] font-medium text-muted-foreground">
                <span className="min-w-0 flex-1 wrap-anywhere">{g.name}</span>
                <span className="flex-none">{g.agents.length}</span>
              </div>
              {g.agents.map((a) => (
                <div
                  key={a.id}
                  className="flex min-w-0 items-center gap-[7px] rounded-[7px] px-1.5 py-1 text-[11.5px] text-foreground"
                  data-testid={`yatfa-agent-${a.id}`}
                >
                  <StatusDot
                    tone={a.running ? 'green' : 'muted'}
                    variant={a.running ? 'solid' : 'ring'}
                    label={a.running ? 'running' : 'not running'}
                  />
                  <span className="min-w-0 flex-1 wrap-anywhere">{a.name}</span>
                  {a.role !== null && <span className="flex-none text-[10px] text-muted-foreground">{a.role}</span>}
                  {a.waitingForPerson && <span className="flex-none text-[10px] text-yellow-500">waiting for you</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function YatfaAgentsSection() {
  const { state, reconnecting } = useYatfaAgents();
  return <YatfaAgentsView state={state} reconnecting={reconnecting} />;
}
