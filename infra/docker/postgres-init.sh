#!/bin/sh
set -eu
psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_user POSTSET_DB_USER
\getenv app_password POSTSET_DB_PASSWORD
\getenv database POSTGRES_DB
CREATE ROLE :"app_user" LOGIN PASSWORD :'app_password';
ALTER DATABASE :"database" OWNER TO :"app_user";
GRANT USAGE, CREATE ON SCHEMA public TO :"app_user";
SQL
