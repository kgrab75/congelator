#!/usr/bin/env bash
set -eu

for name in POSTGRES_PASSWORD CONGELATOR_DB_MIGRATOR_PASSWORD CONGELATOR_DB_RUNTIME_PASSWORD; do
  if [[ ! ${!name} =~ [^[:space:]] ]]; then
    echo "A required PostgreSQL password is blank" >&2
    exit 1
  fi
done

if [[ "$POSTGRES_PASSWORD" == "$CONGELATOR_DB_MIGRATOR_PASSWORD" ||
      "$POSTGRES_PASSWORD" == "$CONGELATOR_DB_RUNTIME_PASSWORD" ||
      "$CONGELATOR_DB_MIGRATOR_PASSWORD" == "$CONGELATOR_DB_RUNTIME_PASSWORD" ]]; then
  echo "PostgreSQL role passwords must be distinct" >&2
  exit 1
fi

exec docker-entrypoint.sh "$@"
