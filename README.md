# ANOXchatbot

Zalazium's AnythingLLM based chatbot. `server/` is the Node API, `collector/`
processes documents and `frontend/` contains the browser UI. The runtime image
is built from `docker/Dockerfile`.

The devcontainer installs Node 22 and the required browser libraries. Its initial
setup installs dependencies and prepares the local environment/database. Start
`yarn dev:server`, `yarn dev:collector` and `yarn dev:frontend` in separate terminals.
Ports 3001 and 3000 are forwarded by the editor. Puppeteer needs its configured
browser capability. Never use a production environment for a local development run.

[Upstream features, configuration and attribution](docs/reference.md).

For isolated verification, CI initializes Prisma and runs the
managed runtime checks, Jest, and the embed and frontend builds. Check sign in
at a narrow viewport in both authentication modes, including a delayed login
response. Use synthetic API replies for this check.

## Development

Open the checkout in VS Code with its devcontainer. It runs as root in
`/workspace` and installs the product tools. Keep local configuration and data
outside Git. See [agent instructions](AGENTS.md) for the project checks.

## Release

Test locally and push to `main`. Run `make prd` only when explicitly asked to release this product. It waits for the successful build of GitHub main as captured at invocation. See the [release policy](https://github.com/ZalaziumGmbH/infrastructure#product-releases).

## PostgreSQL

The default provider is SQLite. For PostgreSQL use separate schema and application
logins on a dedicated product database. From `server/`, generate the PostgreSQL
schema with `node scripts/postgres-schema.cjs`. With the migration login in
`DATABASE_URL`, run `./node_modules/.bin/prisma migrate deploy --schema=prisma/postgres/schema.prisma`.
Then set `ANOX_CHATBOT_DATABASE_URL` to the runtime login. Startup checks the
migration history. Keep the existing storage mount for document files and the
configured vector provider. A conversion must fence writers and preserve both
parts of the recovery point.

For a fenced conversion, initialize an empty target with its provider migrations. Run
`python3 scripts/transfer.py import /path/to/anythingllm.db` in `server/` with psycopg 3
and the migration login in `DATABASE_URL`. For rollback use `export` with an empty migrated
SQLite target. The transfer checks row digests and preserves sequence values before commit.

With the managed PostgreSQL file backend, run `node scripts/transfer-files.cjs`
against the stopped source before removing its storage mount. It verifies
document bytes, agent files, plugin configuration and the installed offline
model assets. At container startup the server rebuilds its working directory
from the product database.
