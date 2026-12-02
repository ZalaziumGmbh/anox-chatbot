const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Client } = require("pg");

async function transfer() {
  const root = path.resolve(process.env.STORAGE_DIR);
  const folders = [
    "documents",
    "direct-uploads",
    "vector-cache",
    "push-notifications",
    "assets",
    "generated-images",
    "generated-files",
  ];
  const files = [];
  function enumerate(folder) {
    if (!fs.existsSync(path.join(root, folder))) return;
    for (const entry of fs.readdirSync(path.join(root, folder), {
      withFileTypes: true,
    })) {
      const key = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        files.push([key, true]);
        enumerate(key);
      } else if (entry.isFile()) files.push([key, false]);
      else throw Error("Unexpected nonregular storage file");
    }
  }
  for (const folder of folders) enumerate(folder);
  const plugin = "plugins/anythingllm_mcp_servers.json";
  if (fs.existsSync(path.join(root, plugin))) files.push([plugin, false]);
  const db = new Client({
    connectionString: process.env.ANOX_CHATBOT_DATABASE_URL,
  });
  await db.connect();
  let bytes = 0,
    count = 0;
  const digest = crypto.createHash("sha256");
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(680713521)");
    for (const [file, directory] of files.sort(([a], [b]) =>
      a.localeCompare(b, "en")
    )) {
      const payload = directory ? null : fs.readFileSync(path.join(root, file));
      await db.query(
        "INSERT INTO chatbot_storage.files(path,content) VALUES ($1,$2) ON CONFLICT(path) DO NOTHING",
        [file, payload]
      );
      const row = (
        await db.query(
          "SELECT content FROM chatbot_storage.files WHERE path=$1",
          [file]
        )
      ).rows[0];
      if (directory ? row.content !== null : !payload.equals(row.content))
        throw Error("Stored content differs");
      digest.update(crypto.createHash("sha256").update(file).digest());
      if (!directory) {
        bytes += payload.length;
        count++;
        digest.update(crypto.createHash("sha256").update(payload).digest());
      }
    }
    const total = Number(
      (await db.query("SELECT COUNT(*) AS n FROM chatbot_storage.files"))
        .rows[0].n
    );
    if (total !== files.length) throw Error("Stored inventory differs");
    await db.query("COMMIT");
    console.log(
      JSON.stringify({
        files: count,
        directories: total - count,
        bytes,
        sha256: digest.digest("hex"),
      })
    );
  } finally {
    await db.end();
  }
}
transfer().catch(() => {
  console.error("Chatbot storage reconciliation failed");
  process.exitCode = 1;
});
