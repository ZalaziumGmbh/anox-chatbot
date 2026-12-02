const fs = require("node:fs");
const path = require("node:path");

// Both Prisma clients share their models. Each database has its own migration history.
const root = path.join(__dirname, "../prisma");
const sqlite = fs.readFileSync(path.join(root, "schema.prisma"), "utf8");
const datasource = /^datasource db \{\n\s*provider = "sqlite"\n\s*url\s*= "[^"]+"\n\}/m;
if (!datasource.test(sqlite)) throw new Error("Unsupported Prisma datasource");
const schema = sqlite.replace(datasource, 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}');
fs.mkdirSync(path.join(root, "postgres"), { recursive: true });
fs.writeFileSync(path.join(root, "postgres/schema.prisma"), schema);
