import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PublicStanding, StandingSnapshotInput } from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor } from "./auth.js";

type Row = {
  rank: number; is_our_team: boolean; opponent_id: string | null; team_name: string;
  points: number; played: number; wins: number; draws: number; losses: number;
  goals_for: number; goals_against: number;
};
type Header = {
  season_id: string; competition_id: string; revision: number; source_reference: string;
  observed_at: Date | string; classification: "official" | "provisional"; published_at: Date | string | null;
};

export function validateStandingRows(input: StandingSnapshotInput): void {
  if (input.sourceReference.trim().length === 0 || !Number.isFinite(Date.parse(input.observedAt))) throw new DomainError(400, "standing_provenance_invalid");
  if (input.rows.some((row) => row.wins + row.draws + row.losses !== row.played)) throw new DomainError(400, "standing_results_inconsistent");
  if (input.rows.filter((row) => row.isOurTeam).length !== 1) throw new DomainError(400, "standing_requires_one_our_team");
  const opponents = input.rows.filter((row) => !row.isOurTeam).map((row) => row.opponentId);
  if (opponents.some((id) => id === null) || new Set(opponents).size !== opponents.length) {
    throw new DomainError(400, "standing_opponents_must_be_unique");
  }
  if (input.rows.some((row) => row.isOurTeam ? row.opponentId !== null : row.opponentId === null || row.opponentId === "")) {
    throw new DomainError(400, "standing_team_identity_invalid");
  }
  if (input.rows.some((row, index) => index > 0 && row.rank < input.rows[index - 1]!.rank)) {
    throw new DomainError(400, "standing_rows_must_be_rank_ordered");
  }
}

async function fetchSnapshot(client: Pool | PoolClient, seasonId: string, competitionId: string, revision?: number) {
  const header = await client.query<Header>(
    `SELECT season_id, competition_id, revision, source_reference, observed_at, classification, published_at
     FROM competition_standings WHERE season_id = $1 AND competition_id = $2
     AND ($3::integer IS NULL OR revision = $3)
     ORDER BY revision DESC LIMIT 1`, [seasonId, competitionId, revision ?? null]);
  const item = header.rows[0];
  if (!item) return null;
  const rows = await client.query<Row>(
    `SELECT r.rank, r.is_our_team, r.opponent_id,
       CASE WHEN r.is_our_team THEN tp.name ELSE o.name END AS team_name,
       r.points, r.played, r.wins, r.draws, r.losses, r.goals_for, r.goals_against
     FROM competition_standing_rows r
     LEFT JOIN team_profile tp ON r.is_our_team
     LEFT JOIN opponents o ON o.id = r.opponent_id
     WHERE r.standing_id = (SELECT id FROM competition_standings WHERE season_id=$1 AND competition_id=$2 AND revision=$3)
     ORDER BY r.sort_order`, [seasonId, competitionId, item.revision]);
  return {
    seasonId: item.season_id, competitionId: item.competition_id, revision: item.revision,
    sourceReference: item.source_reference, observedAt: new Date(item.observed_at).toISOString(),
    classification: item.classification, publishedAt: item.published_at ? new Date(item.published_at).toISOString() : null,
    rows: rows.rows.map((row) => ({ rank: row.rank, isOurTeam: row.is_our_team, opponentId: row.opponent_id,
      teamName: row.team_name, points: row.points, played: row.played, wins: row.wins, draws: row.draws,
      losses: row.losses, goalsFor: row.goals_for, goalsAgainst: row.goals_against })),
  };
}

export async function getAdminStandings(pool: Pool, seasonId: string, competitionId: string) {
  return fetchSnapshot(pool, seasonId, competitionId);
}

export async function saveStandings(pool: Pool, actor: AdminActor, seasonId: string, competitionId: string, input: StandingSnapshotInput) {
  validateStandingRows(input);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`standings:${seasonId}:${competitionId}`]);
    const scope = await client.query(
      `SELECT 1 FROM seasons s JOIN competitions c ON c.id=$2 CROSS JOIN team_profile tp WHERE s.id=$1 AND tp.id=1 AND tp.name IS NOT NULL FOR SHARE OF s, c, tp`, [seasonId, competitionId]);
    if (!scope.rowCount) throw new DomainError(404, "standing_scope_not_found");
    const latest = await client.query<{ revision: number }>(
      "SELECT revision FROM competition_standings WHERE season_id=$1 AND competition_id=$2 ORDER BY revision DESC LIMIT 1 FOR UPDATE",
      [seasonId, competitionId]);
    const current = latest.rows[0]?.revision ?? 0;
    if (input.expectedRevision !== current) throw new DomainError(409, "standing_revision_conflict");
    const revision = current + 1;
    const id = randomUUID();
    await client.query(
      `INSERT INTO competition_standings (id, season_id, competition_id, revision, source_reference, observed_at, classification, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, seasonId, competitionId, revision, input.sourceReference, input.observedAt, input.classification, actor.subject]);
    for (const [sortOrder, row] of input.rows.entries()) {
      if (!row.isOurTeam) {
        const opponent = await client.query("SELECT 1 FROM opponents WHERE id=$1", [row.opponentId]);
        if (!opponent.rowCount) throw new DomainError(400, "standing_opponent_not_found");
      }
      await client.query(
        `INSERT INTO competition_standing_rows (standing_id, season_id, competition_id, sort_order, rank, is_our_team, opponent_id, points, played, wins, draws, losses, goals_for, goals_against)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, seasonId, competitionId, sortOrder, row.rank, row.isOurTeam, row.opponentId, row.points, row.played, row.wins, row.draws, row.losses, row.goalsFor, row.goalsAgainst]);
    }
    await client.query(
      `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes)
       VALUES ($1,'competition_standing',$2,$3,$4,$5,$6,$7::jsonb)`,
      [randomUUID(), id, current === 0 ? "create_revision" : "correct_revision", current === 0 ? "admin_entry" : "admin_correction", actor.subject, `Revision ${revision}`, JSON.stringify({ seasonId, competitionId, revision, sourceReference: input.sourceReference, observedAt: input.observedAt, classification: input.classification, rowCount: input.rows.length })]);
    await client.query("COMMIT");
    return fetchSnapshot(pool, seasonId, competitionId, revision);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function publishStandings(pool: Pool, actor: AdminActor, seasonId: string, competitionId: string, revision: number) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`standings:${seasonId}:${competitionId}`]);
    const result = await client.query(
      `UPDATE competition_standings SET published_at=now()
       WHERE season_id=$1 AND competition_id=$2 AND revision=$3
         AND revision=(SELECT max(revision) FROM competition_standings WHERE season_id=$1 AND competition_id=$2)
         AND published_at IS NULL`, [seasonId, competitionId, revision]);
    if (!result.rowCount) throw new DomainError(409, "standing_revision_not_publishable");
    await client.query(
      `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes)
       VALUES ($1,'competition_standing',$2,'publish','admin_entry',$3,$4,$5::jsonb)`,
      [randomUUID(), `${seasonId}:${competitionId}:${revision}`, actor.subject, `Published revision ${revision}`, JSON.stringify({ seasonId, competitionId, revision })]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
  return fetchSnapshot(pool, seasonId, competitionId, revision);
}

export async function getPublishedStandings(pool: Pool, seasonId: string, competitionId: string): Promise<PublicStanding | null> {
  const gate = await pool.query("SELECT 1 FROM team_profile WHERE id=1 AND published_at IS NOT NULL");
  if (!gate.rowCount) return null;
  const result = await pool.query<{ revision: number }>(
    `SELECT revision FROM competition_standings WHERE season_id=$1 AND competition_id=$2 AND published_at IS NOT NULL
     ORDER BY published_at DESC, revision DESC LIMIT 1`, [seasonId, competitionId]);
  if (!result.rows[0]) return null;
  const snapshot = await fetchSnapshot(pool, seasonId, competitionId, result.rows[0].revision);
  if (!snapshot?.publishedAt) return null;
  return {
    seasonId: snapshot.seasonId,
    competitionId: snapshot.competitionId,
    classification: snapshot.classification,
    publishedAt: snapshot.publishedAt,
    rows: snapshot.rows,
  };
}
