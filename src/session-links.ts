import type { Session } from '@sessiongraph/core/types';
import { viewDateBounds, type ViewState } from '@sessiongraph/core/view-state';
import { recordedUsage, sessionUsage, sumUsage } from '../server/usage';

/** Only substitute missing totals. A thread can report the same usage as its providers. */
function withProviderUsage(thread: Session, providers: Session[]) {
  if (thread.tokens != null || thread.usage?.total != null) return thread;
  const records = providers.flatMap(provider => {
    const usage = provider.usage?.total != null ? provider.usage : recordedUsage({ total: provider.tokens, cost: provider.cost });
    return usage?.total != null ? [usage] : [];
  });
  const partial = records.length !== new Set(thread.linkedSessionIDs).size ||
    providers.some(p => p.usage?.partial || p.coverage?.history !== 'complete');
  const usage = sessionUsage(sumUsage(records), partial);
  if (!usage || usage.total === null) return thread;
  usage.cost = thread.cost ?? (partial ? null : usage.cost);
  return { ...thread, usage, tokens: usage.total, cost: usage.cost };
}

/** One map entry per unambiguous app/provider binding; saved histories stay separate. */
export function visibleSessions(sessions: Session[]): Session[] {
  const owners = new Map<string, Session | null>();
  for (const session of sessions) {
    if (session.source !== 't3-code') continue;
    // Count every claimant, including empty/pending ones, before deciding ownership.
    for (const id of session.linkedSessionIDs || []) {
      if (!owners.has(id)) owners.set(id, session);
      else if (owners.get(id) !== session) owners.set(id, null);
    }
  }
  const unique = new Map<string, string>();
  for (const [id, owner] of owners) {
    const history = owner?.coverage?.history;
    if (owner?.activity?.userMessages && (history === 'complete' || history === 'partial')) unique.set(id, owner.id);
  }
  const folded = new Map<string, Session[]>();
  for (const provider of sessions) {
    const owner = unique.get(provider.id);
    if (owner) {
      const group = folded.get(owner) ?? [];
      group.push(provider);
      folded.set(owner, group);
    }
  }
  const visible: Session[] = [];
  for (const session of sessions) {
    if (unique.has(session.id)) continue;
    const parentID = session.parentID ? unique.get(session.parentID) || session.parentID : undefined;
    const forkID = session.forkID ? unique.get(session.forkID) || session.forkID : undefined;
    const providers = folded.get(session.id);
    const entry = providers ? withProviderUsage(session, providers) : session;
    visible.push(parentID === session.parentID && forkID === session.forkID ? entry : { ...entry, parentID, forkID });
  }
  return visible;
}

export function sessionMatchesSource(session: Session, source: string): boolean {
  return !source || session.source === source || Boolean(session.source === 't3-code' && session.linkedSessionIDs?.some((id) => id.startsWith(`${source}:`)));
}

export function sessionsInView(sessions: Session[], view: ViewState) {
  const { min, max } = viewDateBounds(view);
  return sessions.filter(s => sessionMatchesSource(s, view.sourceID) && (!view.projectID || s.projectID === view.projectID) &&
    (!view.directory || s.directory === view.directory) && (view.includeChildren || !s.parentID || Boolean(s.forkID)) &&
    (view.includeArchived || !s.archived) && s.created >= min && s.created <= max);
}
