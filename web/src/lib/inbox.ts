import { api, type BattlecardDetail, type OpportunityListItem, type SessionState } from '../api';
import { fetchCached, getCached, prefetchCached } from './cache';

export interface OppListResponse {
  items: OpportunityListItem[];
  counts: Record<string, number>;
  country_counts?: Record<string, number>;
}

export function loadQueue(query: string, force = false) {
  return fetchCached(`opp-list:${query}`, () => api<OppListResponse>(`/opportunities?${query}`), { force, staleTimeMs: 12_000 });
}

export function prefetchDossier(id: string) {
  prefetchCached(`opp-detail:${id}`, () => api<BattlecardDetail>(`/opportunities/${id}`), 15_000);
}

// Start the authenticated default queue while the browser loads React and the workspace UI.
export const initialSession = api<SessionState>('/auth/session').catch(() => ({ authenticated: false, needsSetup: false }));
initialSession.then(session => {
  if (!session.authenticated || (location.hash && location.hash !== '#battlecards')) return;
  const query = 'status=ACTIVE_BATTLE';
  void loadQueue(query).then(result => {
    if (result.items.length && getCached(`opp-list:${query}`) === result) prefetchDossier(result.items[0].id);
  }).catch(() => { /* The mounted queue handles errors. */ });
});
