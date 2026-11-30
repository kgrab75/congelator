import { Migration } from '@mikro-orm/migrations';

export class Migration20261130000100 extends Migration {
  override up(): void {
    // Schema generated from the pinned Better Auth PostgreSQL adapter with database rate limits.
    this.addSql(`
      CREATE TABLE auth."user" (
        id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
        "emailVerified" boolean NOT NULL, image text,
        "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE auth.session (
        id text PRIMARY KEY, "expiresAt" timestamptz NOT NULL, token text NOT NULL UNIQUE,
        "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamptz NOT NULL,
        "ipAddress" text, "userAgent" text, "passwordProof" text,
        "userId" text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE
      );
      CREATE TABLE auth.account (
        id text PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL,
        "userId" text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
        "accessToken" text, "refreshToken" text, "idToken" text,
        "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz,
        scope text, password text, "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" timestamptz NOT NULL, UNIQUE ("providerId", "accountId")
      );
      CREATE TABLE auth.verification (
        id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, "expiresAt" timestamptz NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE auth."rateLimit" (
        id text PRIMARY KEY, key text NOT NULL UNIQUE, count integer NOT NULL, "lastRequest" bigint NOT NULL
      );
      CREATE INDEX "session_userId_idx" ON auth.session ("userId");
      CREATE INDEX "account_userId_idx" ON auth.account ("userId");
      CREATE INDEX verification_identifier_idx ON auth.verification (identifier);
      CREATE FUNCTION auth.check_session_password() RETURNS trigger LANGUAGE plpgsql
      SET search_path = pg_catalog, auth AS $$
      DECLARE
        current_password text;
      BEGIN
        IF NEW."passwordProof" IS NULL THEN
          RETURN NEW;
        END IF;
        -- Serialize session insertion with the reset transaction's credential update.
        SELECT password INTO current_password FROM auth.account
        WHERE "providerId" = 'credential' AND "accountId" = NEW."userId" AND "userId" = NEW."userId"
        FOR SHARE;
        IF current_password IS NULL OR
           encode(sha256(convert_to(current_password, 'UTF8')), 'hex') <> NEW."passwordProof" THEN
          RAISE EXCEPTION 'Authentication credential changed' USING ERRCODE = '23514';
        END IF;
        NEW."passwordProof" := NULL;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER check_session_password BEFORE INSERT ON auth.session
        FOR EACH ROW EXECUTE FUNCTION auth.check_session_password();
      CREATE FUNCTION auth.revoke_sessions_on_credential_change() RETURNS trigger LANGUAGE plpgsql
      SET search_path = pg_catalog, auth AS $$
      BEGIN
        -- Better Auth's reset can delete sessions before taking the credential row lock.
        DELETE FROM auth.session WHERE "userId" = NEW."userId";
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER revoke_sessions_on_credential_change AFTER UPDATE OF password ON auth.account
        FOR EACH ROW
        WHEN (NEW."providerId" = 'credential' AND OLD.password IS DISTINCT FROM NEW.password)
        EXECUTE FUNCTION auth.revoke_sessions_on_credential_change();
      GRANT USAGE ON SCHEMA auth TO congelator_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON auth."user", auth.session, auth.account,
        auth.verification, auth."rateLimit" TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE auth."rateLimit", auth.verification, auth.account, auth.session, auth."user";');
    this.addSql('DROP FUNCTION auth.check_session_password();');
    this.addSql('DROP FUNCTION auth.revoke_sessions_on_credential_change();');
    this.addSql('REVOKE USAGE ON SCHEMA auth FROM congelator_runtime;');
  }
}
