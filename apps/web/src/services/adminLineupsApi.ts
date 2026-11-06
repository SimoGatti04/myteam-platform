import type { MatchLineupReplaceRequest } from '@myteam/contracts';
import { apiService } from './api';

/** Admin-only persisted match selection. A lineup is not proof of participation. */
export const adminLineupsApi = {
  get(matchId: string) {
    return apiService.getAdminMatchLineup(matchId);
  },
  replace(matchId: string, request: MatchLineupReplaceRequest) {
    return apiService.replaceAdminMatchLineup(matchId, request);
  },
};
