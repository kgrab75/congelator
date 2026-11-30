#!/usr/bin/env bash
set -euo pipefail

check_role() {
  PGCONNECT_TIMEOUT=3 PGREQUIREAUTH=scram-sha-256 psql --no-psqlrc --no-password --host 127.0.0.1 \
    --username "$1" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 -Atqc "$2" | grep -qx t
}

marker='EXISTS (SELECT 1 FROM app.poc_bootstrap_status WHERE id)'
PGPASSWORD="$CONGELATOR_DB_MIGRATOR_PASSWORD" check_role congelator_migrator \
  "SELECT $marker AND has_schema_privilege('poc_migrations', 'CREATE')"
PGPASSWORD="$CONGELATOR_DB_RUNTIME_PASSWORD" check_role congelator_runtime "SELECT $marker"
