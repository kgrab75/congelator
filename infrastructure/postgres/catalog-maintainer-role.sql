-- Run as the database bootstrap administrator before applying CAT-002 to an
-- existing installation. Assign this role only to trusted operator logins.
BEGIN;
DO $$
DECLARE maintainer_oid oid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'congelator_catalog_maintainer') THEN
    CREATE ROLE congelator_catalog_maintainer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  SELECT oid INTO maintainer_oid FROM pg_catalog.pg_roles WHERE rolname = 'congelator_catalog_maintainer'
    AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Catalog maintainer role has unsafe attributes' USING ERRCODE = '42501';
  END IF;
  -- Only direct, non-delegable grants to individual logins are allowed.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = maintainer_oid)
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS operator_role ON operator_role.oid = membership.member
      WHERE membership.roleid = maintainer_oid AND (
        operator_role.rolname IN ('congelator_runtime', 'congelator_migrator')
        OR NOT operator_role.rolcanlogin OR membership.admin_option
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = operator_role.oid)
      )
    ) THEN
    RAISE EXCEPTION 'Catalog maintainer role has unsafe memberships' USING ERRCODE = '42501';
  END IF;
END;
$$;
GRANT CONNECT ON DATABASE congelator TO congelator_catalog_maintainer;
GRANT USAGE ON SCHEMA app TO congelator_catalog_maintainer;
COMMIT;
