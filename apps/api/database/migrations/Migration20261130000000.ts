import { Migration } from '@mikro-orm/migrations';

export class Migration20261130000000 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.tenant_probe (
        household_id uuid NOT NULL,
        id integer NOT NULL,
        note text NOT NULL,
        PRIMARY KEY (household_id, id)
      );
    `);
    this.addSql('ALTER TABLE app.tenant_probe ENABLE ROW LEVEL SECURITY;');
    this.addSql('ALTER TABLE app.tenant_probe FORCE ROW LEVEL SECURITY;');

    const tenantContext = "pg_catalog.current_setting('app.household_id', true)";
    const matchesTenant = `household_id = CASE
      WHEN pg_catalog.pg_input_is_valid(${tenantContext}, 'uuid') THEN ${tenantContext}::uuid
    END`;
    this.addSql(`
      CREATE POLICY tenant_probe_household ON app.tenant_probe
        FOR ALL TO congelator_runtime
        USING (${matchesTenant})
        WITH CHECK (${matchesTenant});
    `);
    this.addSql('GRANT SELECT, INSERT, UPDATE, DELETE ON app.tenant_probe TO congelator_runtime;');
  }

  override down(): void {
    this.addSql('DROP TABLE app.tenant_probe;');
  }
}
