import type { Pool, PoolClient } from 'pg';
import type { HouseholdLifecycleStore, MembershipEnd } from '../application/household-lifecycle.js';
import type { HouseholdMembership, HouseholdStore } from '../application/households.js';
import type { InvitationStore } from '../application/invitations.js';

interface MembershipRow {
  id: string;
  name: string;
  created_at: Date;
  role: HouseholdMembership['role'];
}

const membershipsSql = `
  SELECT household.id, household.name, household.created_at, membership.role
  FROM app.membership AS membership
  JOIN app.household AS household ON household.id = membership.household_id
  WHERE membership.user_id = $1
`;

function project(row: MembershipRow): HouseholdMembership {
  return { id: row.id, name: row.name, createdAt: row.created_at.toISOString(), role: row.role };
}

export class PostgresHouseholdStore implements HouseholdStore, InvitationStore, HouseholdLifecycleStore {
  constructor(private readonly pool: Pool) {}

  create(actorId: string, name: string) {
    return this.withActor(actorId, async (client) => {
      const { rows: [{ id }] } = await client.query<{ id: string }>(
        'SELECT app.create_household($1) AS id', [name],
      );
      const { rows: [created] } = await client.query<MembershipRow>(`${membershipsSql} AND household.id = $2`, [
        actorId, id,
      ]);
      if (!created) throw new Error('Created household membership is unavailable');
      return project(created);
    });
  }

  list(actorId: string) {
    return this.withActor(actorId, async (client) => {
      const result = await client.query<MembershipRow>(`
        ${membershipsSql} ORDER BY household.created_at, household.id
      `, [actorId]);
      return result.rows.map(project);
    });
  }

  find(actorId: string, householdId: string) {
    return this.withActor(actorId, async (client) => {
      const { rows: [row] } = await client.query<MembershipRow>(`${membershipsSql} AND household.id = $2`, [
        actorId, householdId,
      ]);
      return row ? project(row) : null;
    });
  }

  async transferOwnership(actorId: string, householdId: string, recipientId: string): Promise<boolean> {
    try {
      return await this.withCurrentHouseholdState(actorId, async (client) => {
        const { rows: [{ transferred }] } = await client.query<{ transferred: boolean }>(
          'SELECT app.transfer_ownership($1, $2) AS transferred', [householdId, recipientId],
        );
        return transferred;
      });
    } catch {
      throw new Error('Could not transfer household ownership');
    }
  }

  async issue(actorId: string, householdId: string, email: string, codeHash: string) {
    try {
      return await this.withActor(actorId, async (client) => {
        const { rows: [{ expires_at }] } = await client.query<{ expires_at: Date | null }>(
          'SELECT app.issue_invitation($1, $2, $3) AS expires_at', [householdId, email, codeHash],
        );
        return expires_at?.toISOString() ?? null;
      });
    } catch {
      throw new Error('Could not issue household invitation');
    }
  }

  async accept(actorId: string, codeHash: string) {
    try {
      return await this.withActor(actorId, async (client) => {
        const { rows: [{ household_id }] } = await client.query<{ household_id: string | null }>(
          'SELECT app.accept_invitation($1) AS household_id', [codeHash],
        );
        return household_id;
      });
    } catch {
      throw new Error('Could not accept household invitation');
    }
  }

  endMembership(actorId: string, householdId: string, memberId: string | null) {
    return this.withCurrentHouseholdState(actorId, async (client) => {
      const { rows: [{ result }] } = await client.query<{ result: MembershipEnd }>(
        'SELECT app.end_household_membership($1, $2) AS result', [householdId, memberId],
      );
      return result;
    });
  }

  prepareDeletion(actorId: string, householdId: string, digest: string) {
    return this.withCurrentHouseholdState(actorId, async (client) => {
      const { rows: [confirmation] } = await client.query<{ name: string; expires_at: Date }>(
        'SELECT name, expires_at FROM app.prepare_household_deletion($1, $2)', [householdId, digest],
      );
      return confirmation ? { name: confirmation.name, expiresAt: confirmation.expires_at.toISOString() } : null;
    });
  }

  deleteHousehold(actorId: string, householdId: string, digest: string) {
    return this.withCurrentHouseholdState(actorId, async (client) => {
      const { rows: [{ deleted }] } = await client.query<{ deleted: boolean }>(
        'SELECT app.delete_household($1, $2) AS deleted', [householdId, digest],
      );
      return deleted;
    });
  }

  private async withCurrentHouseholdState<T>(actorId: string, work: (client: PoolClient) => Promise<T>) {
    try {
      return await this.withActor(actorId, work, 'BEGIN ISOLATION LEVEL READ COMMITTED');
    } catch {
      throw new Error('Household lifecycle operation failed');
    }
  }

  private async withActor<T>(
    actorId: string, work: (client: PoolClient) => Promise<T>, begin = 'BEGIN',
  ): Promise<T> {
    const client = await this.pool.connect();
    let canReuse = false;
    try {
      await client.query(begin);
      try {
        await client.query("SELECT pg_catalog.set_config('app.user_id', $1, true)", [actorId]);
        const result = await work(client);
        await client.query('COMMIT');
        canReuse = true;
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
          canReuse = true;
        } catch {
          // A connection with uncertain transaction state must leave the pool.
        }
        throw error;
      }
    } finally {
      client.release(!canReuse);
    }
  }
}
