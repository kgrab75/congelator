\set bootstrap_password ''
\set migrator_password ''
\set runtime_password ''
\getenv bootstrap_password POSTGRES_PASSWORD
\getenv migrator_password CONGELATOR_DB_MIGRATOR_PASSWORD
\getenv runtime_password CONGELATOR_DB_RUNTIME_PASSWORD

BEGIN;

-- Validation and role creation carry passwords in the SQL statements.
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';

SELECT :'bootstrap_password' ~ '[^[:space:]]'
   AND :'migrator_password' ~ '[^[:space:]]'
   AND :'runtime_password' ~ '[^[:space:]]'
   AND :'migrator_password' <> :'bootstrap_password'
   AND :'runtime_password' NOT IN (:'bootstrap_password', :'migrator_password')
   AS valid_passwords \gset
\if :valid_passwords
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'Provide three distinct, nonblank PostgreSQL bootstrap, migrator and runtime passwords';
  END $$;
\endif

CREATE ROLE congelator_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'migrator_password';
CREATE ROLE congelator_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'runtime_password';
CREATE ROLE congelator_catalog_maintainer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

REVOKE ALL ON DATABASE congelator FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
GRANT CONNECT ON DATABASE congelator TO congelator_migrator, congelator_runtime, congelator_catalog_maintainer;
REVOKE ALL ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA app AUTHORIZATION congelator_migrator;
CREATE SCHEMA poc_migrations AUTHORIZATION congelator_migrator;
GRANT USAGE ON SCHEMA app TO congelator_runtime, congelator_catalog_maintainer;

CREATE TABLE app.poc_bootstrap_status (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  completed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app.poc_bootstrap_status (id) VALUES (true);
REVOKE ALL ON app.poc_bootstrap_status FROM PUBLIC;
GRANT SELECT ON app.poc_bootstrap_status TO congelator_migrator, congelator_runtime;

COMMIT;
