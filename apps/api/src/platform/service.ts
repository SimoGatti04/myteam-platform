import type { Pool } from "pg";
import type {
  AdminCompetitionParticipantsDto,
  AdminMatchesQuery,
  AdminPlayerReferencesDto,
  AdminPollDto,
  AdminRosterMembershipsQuery,
  AdminTeamDto,
  CompetitionClockSettings,
  CompetitionCreateRequest,
  CompetitionDto,
  LiveMatchClockAck,
  LiveMatchClockCommand,
  LiveMatchEventScore,
  LiveMatchScoreAck,
  LiveMatchScoreCommand,
  LiveMatchState,
  MatchCreateRequest,
  MatchDto,
  MatchEventCorrectionRequest,
  MatchEventCreateRequest,
  MatchEventDto,
  MatchParticipationDto,
  MatchParticipationFactClearRequest,
  MatchParticipationFactUpsertRequest,
  MatchRescheduleRequest,
  MatchResultDto,
  MatchResultUpsertRequest,
  MatchSchedulePatchRequest,
  OpponentCorrectionRequest,
  OpponentCreateRequest,
  OpponentDto,
  PlayerCorrectionRequest,
  PlayerCreateRequest,
  PlayerDto,
  PollAnnounceRequest,
  PollCancelRequest,
  PollCreateRequest,
  PollDto,
  PollOpenRequest,
  PollOptionInput,
  PollVoteRequest,
  PollVoteResponse,
  PublicMatchDto,
  PublicMatchScoreboardDto,
  PublicMatchesDto,
  PublicPollsDto,
  PublicRosterDto,
  PublicTeamDto,
  RosterMembershipCorrectionRequest,
  RosterMembershipCreateRequest,
  RosterMembershipDto,
  RosterMembershipEndRequest,
  RosterMembershipJerseyUpdateRequest,
  RosterMembershipRestoreRequest,
  SeasonArchiveRequest,
  SeasonCreateRequest,
  SeasonDto,
  SeasonRenameRequest,
  SeasonReopenRequest,
  SeasonRosterInitializeRequest,
  SeasonRosterInitializeResult,
  TeamConfigurationRequest,
} from "@myteam/contracts";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import type { AdminActor } from "./shared.js";
import { TeamRosterService } from "./team-roster-service.js";
import { MatchesCompetitionsService } from "./matches-competitions-service.js";
import { MatchEventsService } from "./match-events-service.js";
import { PollsService } from "./polls-service.js";

export {
  appendAudit,
  inTransaction,
  type AdminActor,
  type AuditChange,
  type AuditChanges,
} from "./shared.js";
export {
  resolveLineupSubject,
  validateMatchEventCreateInput,
  type ValidatedMatchEventInput,
} from "./match-events-service.js";

/**
 * Facade over the Core platform domain services.
 * Preserves the single entry point used by routes and tests while keeping each
 * domain area in its own module.
 */
export class PlatformService {
  private readonly teamRoster: TeamRosterService;
  private readonly matchesCompetitions: MatchesCompetitionsService;
  private readonly matchEvents: MatchEventsService;
  private readonly polls: PollsService;

  constructor(pool: Pool) {
    this.teamRoster = new TeamRosterService(pool);
    this.matchesCompetitions = new MatchesCompetitionsService(pool);
    this.matchEvents = new MatchEventsService(pool);
    this.polls = new PollsService(pool);
  }

  // --- Team, seasons, players, roster & opponents ---

  listAdminSeasons(): Promise<SeasonDto[]> { return this.teamRoster.listAdminSeasons(); }
  createSeason(input: SeasonCreateRequest, actor: AdminActor): Promise<SeasonDto> { return this.teamRoster.createSeason(input, actor); }
  renameSeason(seasonId: string, input: SeasonRenameRequest, actor: AdminActor): Promise<SeasonDto> { return this.teamRoster.renameSeason(seasonId, input, actor); }
  archiveSeason(seasonId: string, input: SeasonArchiveRequest, actor: AdminActor): Promise<SeasonDto> { return this.teamRoster.archiveSeason(seasonId, input, actor); }
  reopenSeason(seasonId: string, input: SeasonReopenRequest, actor: AdminActor): Promise<SeasonDto> { return this.teamRoster.reopenSeason(seasonId, input, actor); }
  isSeasonSyncAllowed(seasonId: string, trigger: "automatic" | "manual"): Promise<boolean> { return this.teamRoster.isSeasonSyncAllowed(seasonId, trigger); }

  getAdminTeam(): Promise<AdminTeamDto | null> { return this.teamRoster.getAdminTeam(); }
  configureTeam(input: TeamConfigurationRequest, actor: AdminActor): Promise<AdminTeamDto> { return this.teamRoster.configureTeam(input, actor); }
  publishTeam(actor: AdminActor): Promise<AdminTeamDto> { return this.teamRoster.publishTeam(actor); }

  listAdminPlayers(): Promise<PlayerDto[]> { return this.teamRoster.listAdminPlayers(); }
  createPlayer(input: PlayerCreateRequest, actor: AdminActor): Promise<PlayerDto> { return this.teamRoster.createPlayer(input, actor); }
  correctPlayer(id: string, input: PlayerCorrectionRequest, actor: AdminActor): Promise<PlayerDto> { return this.teamRoster.correctPlayer(id, input, actor); }
  getPlayerReferences(id: string): Promise<AdminPlayerReferencesDto> { return this.teamRoster.getPlayerReferences(id); }
  deletePlayer(id: string, actor: AdminActor): Promise<void> { return this.teamRoster.deletePlayer(id, actor); }

  listAdminRosterMemberships(query: AdminRosterMembershipsQuery): Promise<RosterMembershipDto[]> { return this.teamRoster.listAdminRosterMemberships(query); }
  initializeSeasonRoster(seasonId: string, input: SeasonRosterInitializeRequest, actor: AdminActor): Promise<SeasonRosterInitializeResult> { return this.teamRoster.initializeSeasonRoster(seasonId, input, actor); }
  createRosterMembership(input: RosterMembershipCreateRequest, actor: AdminActor): Promise<RosterMembershipDto> { return this.teamRoster.createRosterMembership(input, actor); }
  archiveRosterMembership(id: string, input: RosterMembershipEndRequest, actor: AdminActor): Promise<RosterMembershipDto> { return this.teamRoster.archiveRosterMembership(id, input, actor); }
  restoreRosterMembership(id: string, input: RosterMembershipRestoreRequest, actor: AdminActor): Promise<RosterMembershipDto> { return this.teamRoster.restoreRosterMembership(id, input, actor); }
  updateRosterMembershipJersey(id: string, input: RosterMembershipJerseyUpdateRequest, actor: AdminActor): Promise<RosterMembershipDto> { return this.teamRoster.updateRosterMembershipJersey(id, input, actor); }
  correctRosterMembership(id: string, input: RosterMembershipCorrectionRequest, actor: AdminActor): Promise<RosterMembershipDto> { return this.teamRoster.correctRosterMembership(id, input, actor); }

  listAdminOpponents(): Promise<OpponentDto[]> { return this.teamRoster.listAdminOpponents(); }
  createOpponent(input: OpponentCreateRequest, actor: AdminActor): Promise<OpponentDto> { return this.teamRoster.createOpponent(input, actor); }
  correctOpponent(id: string, input: OpponentCorrectionRequest, actor: AdminActor): Promise<OpponentDto> { return this.teamRoster.correctOpponent(id, input, actor); }
  deleteOpponent(id: string, actor: AdminActor): Promise<void> { return this.teamRoster.deleteOpponent(id, actor); }

  getPublicTeam(): Promise<PublicTeamDto> { return this.teamRoster.getPublicTeam(); }
  getPublicRoster(requestedSeasonId?: string): Promise<PublicRosterDto> { return this.teamRoster.getPublicRoster(requestedSeasonId); }

  // --- Competitions & matches ---

  listAdminCompetitions(): Promise<CompetitionDto[]> { return this.matchesCompetitions.listAdminCompetitions(); }
  createCompetition(input: CompetitionCreateRequest, actor: AdminActor): Promise<CompetitionDto> { return this.matchesCompetitions.createCompetition(input, actor); }
  updateCompetitionClockSettings(competitionId: string, input: CompetitionClockSettings, actor: AdminActor): Promise<CompetitionDto> { return this.matchesCompetitions.updateCompetitionClockSettings(competitionId, input, actor); }
  deleteCompetition(competitionId: string, actor: AdminActor): Promise<void> { return this.matchesCompetitions.deleteCompetition(competitionId, actor); }
  listAdminCompetitionParticipants(competitionId: string): Promise<AdminCompetitionParticipantsDto> { return this.matchesCompetitions.listAdminCompetitionParticipants(competitionId); }

  listAdminMatches(query: AdminMatchesQuery): Promise<MatchDto[]> { return this.matchesCompetitions.listAdminMatches(query); }
  createMatch(input: MatchCreateRequest, actor: AdminActor): Promise<MatchDto> { return this.matchesCompetitions.createMatch(input, actor); }
  archiveMatch(matchId: string, reason: string, actor: AdminActor): Promise<MatchDto> { return this.matchesCompetitions.archiveMatch(matchId, reason, actor); }
  unarchiveMatch(matchId: string, reason: string, actor: AdminActor): Promise<MatchDto> { return this.matchesCompetitions.unarchiveMatch(matchId, reason, actor); }
  deleteManualMatch(matchId: string, reason: string, actor: AdminActor): Promise<{ id: string; deleted: true }> { return this.matchesCompetitions.deleteManualMatch(matchId, reason, actor); }
  updateMatchSchedule(id: string, input: MatchSchedulePatchRequest, actor: AdminActor, liveProof: LiveSessionOwnership | null = null): Promise<MatchDto> { return this.matchesCompetitions.updateMatchSchedule(id, input, actor, liveProof); }
  rescheduleMatch(id: string, input: MatchRescheduleRequest, actor: AdminActor, liveProof: LiveSessionOwnership | null = null): Promise<MatchDto> { return this.matchesCompetitions.rescheduleMatch(id, input, actor, liveProof); }
  getMatchPlayedOn(id: string): Promise<{ playedOn: string | null }> { return this.matchesCompetitions.getMatchPlayedOn(id); }
  updateMatchPlayedOn(id: string, playedOn: string | null, reason: string, actor: AdminActor, liveProof: LiveSessionOwnership | null = null): Promise<{ playedOn: string | null }> { return this.matchesCompetitions.updateMatchPlayedOn(id, playedOn, reason, actor, liveProof); }
  publishMatch(id: string, actor: AdminActor, liveProof: LiveSessionOwnership | null = null): Promise<MatchDto> { return this.matchesCompetitions.publishMatch(id, actor, liveProof); }

  getPublicMatch(id: string): Promise<PublicMatchDto> { return this.matchesCompetitions.getPublicMatch(id); }
  getPublicMatches(): Promise<PublicMatchesDto> { return this.matchesCompetitions.getPublicMatches(); }

  // --- Match results, LIVE commands, participation & events ---

  upsertMatchResult(matchId: string, input: MatchResultUpsertRequest, actor: AdminActor, liveProof: LiveSessionOwnership | null = null): Promise<MatchResultDto> { return this.matchEvents.upsertMatchResult(matchId, input, actor, liveProof); }
  applyLiveMatchClockCommand(matchId: string, input: LiveMatchClockCommand, actor: AdminActor, liveProof: LiveSessionOwnership): Promise<{ ack: LiveMatchClockAck; created: boolean }> { return this.matchEvents.applyLiveMatchClockCommand(matchId, input, actor, liveProof); }
  applyLiveMatchScoreCommand(matchId: string, input: LiveMatchScoreCommand, actor: AdminActor, liveProof: LiveSessionOwnership): Promise<{ ack: LiveMatchScoreAck; created: boolean }> { return this.matchEvents.applyLiveMatchScoreCommand(matchId, input, actor, liveProof); }
  getAdminLiveMatchState(): Promise<LiveMatchState> { return this.matchEvents.getAdminLiveMatchState(); }
  getAdminMatchResult(matchId: string): Promise<MatchResultDto> { return this.matchEvents.getAdminMatchResult(matchId); }
  listAdminMatchEvents(matchId: string): Promise<MatchEventDto[]> { return this.matchEvents.listAdminMatchEvents(matchId); }
  getAdminMatchParticipation(matchId: string): Promise<MatchParticipationDto> { return this.matchEvents.getAdminMatchParticipation(matchId); }
  setAdminMatchParticipationFact(matchId: string, subjectId: string, input: MatchParticipationFactUpsertRequest, actor: AdminActor): Promise<MatchParticipationDto> { return this.matchEvents.setAdminMatchParticipationFact(matchId, subjectId, input, actor); }
  clearAdminMatchParticipationFact(matchId: string, subjectId: string, input: MatchParticipationFactClearRequest, actor: AdminActor): Promise<MatchParticipationDto> { return this.matchEvents.clearAdminMatchParticipationFact(matchId, subjectId, input, actor); }
  createMatchEvent(matchId: string, input: MatchEventCreateRequest, actor: AdminActor, liveProof: LiveSessionOwnership | null = null, sourceKind: "admin_entry" | "live_command" = "admin_entry"): Promise<{ event: MatchEventDto; created: boolean; createdAt: string; score: LiveMatchEventScore | null }> { return this.matchEvents.createMatchEvent(matchId, input, actor, liveProof, sourceKind); }
  undoLiveMatchEvent(matchId: string, commandId: string, actor: AdminActor, proof: LiveSessionOwnership): Promise<void> { return this.matchEvents.undoLiveMatchEvent(matchId, commandId, actor, proof); }
  correctMatchEvent(matchId: string, eventId: string, input: MatchEventCorrectionRequest, actor: AdminActor, proof: LiveSessionOwnership | null = null): Promise<MatchEventDto> { return this.matchEvents.correctMatchEvent(matchId, eventId, input, actor, proof); }
  getPublicMatchScoreboard(id: string): Promise<PublicMatchScoreboardDto> { return this.matchEvents.getPublicMatchScoreboard(id); }

  // --- Polls ---

  createPoll(input: PollCreateRequest, actor: AdminActor): Promise<PollDto> { return this.polls.createPoll(input, actor); }
  listAdminPolls(): Promise<PollDto[]> { return this.polls.listAdminPolls(); }
  getAdminPoll(pollId: string): Promise<AdminPollDto> { return this.polls.getAdminPoll(pollId); }
  listEligiblePollCandidates(pollId: string): Promise<{ pollId: string; candidates: { playerId: string; displayName: string }[] }> { return this.polls.listEligiblePollCandidates(pollId); }
  replacePollCandidates(pollId: string, options: readonly PollOptionInput[], actor: AdminActor): Promise<AdminPollDto> { return this.polls.replacePollCandidates(pollId, options, actor); }
  correctPollOptionText(pollId: string, candidateId: string, text: string, actor: AdminActor): Promise<AdminPollDto> { return this.polls.correctPollOptionText(pollId, candidateId, text, actor); }
  openPoll(pollId: string, input: PollOpenRequest, actor: AdminActor): Promise<AdminPollDto> { return this.polls.openPoll(pollId, input, actor); }
  schedulePoll(pollId: string, opensAt: string | null, closesAt: string | null, actor: AdminActor): Promise<AdminPollDto> { return this.polls.schedulePoll(pollId, opensAt, closesAt, actor); }
  processScheduledPolls(): Promise<void> { return this.polls.processScheduledPolls(); }
  reopenPoll(pollId: string, input: PollOpenRequest, actor: AdminActor): Promise<AdminPollDto> { return this.polls.reopenPoll(pollId, input, actor); }
  reschedulePollClose(pollId: string, input: PollOpenRequest, actor: AdminActor): Promise<AdminPollDto> { return this.polls.reschedulePollClose(pollId, input, actor); }
  closePoll(pollId: string, actor: AdminActor): Promise<AdminPollDto> { return this.polls.closePoll(pollId, actor); }
  announcePoll(pollId: string, input: PollAnnounceRequest, actor: AdminActor): Promise<AdminPollDto> { return this.polls.announcePoll(pollId, input, actor); }
  setPollVisibility(pollId: string, visibility: "hidden" | "full" | "winners", actor: AdminActor): Promise<AdminPollDto> { return this.polls.setPollVisibility(pollId, visibility, actor); }
  correctPollWinners(pollId: string, winnerIds: string[], reason: string, actor: AdminActor): Promise<AdminPollDto> { return this.polls.correctPollWinners(pollId, winnerIds, reason, actor); }
  cancelPoll(pollId: string, input: PollCancelRequest, actor: AdminActor): Promise<AdminPollDto> { return this.polls.cancelPoll(pollId, input, actor); }
  listPublicPolls(): Promise<PublicPollsDto> { return this.polls.listPublicPolls(); }
  getPublicPoll(pollId: string, cookieHeader: string | undefined) { return this.polls.getPublicPoll(pollId, cookieHeader); }
  castVote(pollId: string, input: PollVoteRequest, cookieHeader: string | undefined, rateKey: string): Promise<PollVoteResponse> { return this.polls.castVote(pollId, input, cookieHeader, rateKey); }
}
