#!/bin/sh
# Run in the isolated CI checkout after managed-smoke populated its SQLite database.
set -eu
test "$(id -u)" != 0
test "${SYNTHETIC_TEST:-}" = 1
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
node scripts/postgres-schema.cjs
./node_modules/.bin/prisma migrate deploy --schema prisma/postgres/schema.prisma
./node_modules/.bin/prisma migrate diff --from-url "$DATABASE_URL" \
    --to-schema-datamodel prisma/postgres/schema.prisma --exit-code
python3 scripts/transfer.py import storage/anythingllm.db
mkdir "$scratch/prisma" "$scratch/storage"
cp prisma/schema.prisma "$scratch/prisma/"
cp -R prisma/migrations "$scratch/prisma/"
./node_modules/.bin/prisma migrate deploy --schema "$scratch/prisma/schema.prisma"
python3 scripts/transfer.py export "$scratch/storage/anythingllm.db"
python3 - "$scratch/storage/anythingllm.db" <<'PY'
import sqlite3
import sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 2
    assert db.execute("PRAGMA foreign_key_check").fetchone() is None
PY
mkdir "$scratch/file-cache"
STORAGE_DIR="$scratch/file-cache" CHATBOT_FILE_BACKEND=postgres \
    ANOX_CHATBOT_DATABASE_URL="$DATABASE_URL" node scripts/storage-smoke.cjs
