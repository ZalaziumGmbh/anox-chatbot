const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const enabled = () => process.env.CHATBOT_FILE_BACKEND === "postgres";
const roots = new Set([
  "documents",
  "anythingllm-fs",
  "direct-uploads",
  "vector-cache",
  "push-notifications",
  "plugins",
  "generated-images",
  "generated-files",
  "assets",
]);
let pool;

function database() {
  if (!pool) {
    const { Pool } = require("pg");
    pool = new Pool({
      connectionString: process.env.ANOX_CHATBOT_DATABASE_URL,
      max: 3,
      allowExitOnIdle: true,
    });
  }
  return pool;
}

function relative(file, restoring = false) {
  const root = path.resolve(process.env.STORAGE_DIR);
  const key = path.relative(root, path.resolve(file));
  const parts = key.split(path.sep);
  const known = roots.has(parts[0]) || (restoring && parts[0] === "models");
  if (!known || parts.some((p) => !p || p === "." || p === ".."))
    throw Error("Invalid managed storage path");
  return key;
}

function publish(file, bytes, restoring = false) {
  const root = fs.realpathSync(process.env.STORAGE_DIR);
  let parent = root;
  for (const piece of relative(file, restoring).split(path.sep).slice(0, -1)) {
    parent = path.join(parent, piece);
    try {
      fs.mkdirSync(parent, { mode: 0o700 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    if (!fs.lstatSync(parent).isDirectory())
      throw Error("Invalid managed storage directory");
  }
  const temp = path.join(path.dirname(file), ".partial-" + randomUUID());
  try {
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Serialize durable mutations and cache publication across the server and collector.
// Database commit precedes local visibility. Boot rebuilds the disposable projection.
async function mutate(sql, args, apply) {
  const client = await database().connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock(680713521)");
    locked = true;
    const result = await client.query(sql, args);
    apply(result);
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock(680713521)");
      client.release();
    } catch (error) {
      client.release(true);
      throw error;
    }
  }
}

async function write(file, value) {
  if (!enabled()) return fs.writeFileSync(file, value);
  const bytes = Buffer.from(value);
  await mutate(
    "INSERT INTO chatbot_storage.files(path,content) VALUES ($1,$2) ON CONFLICT(path) DO UPDATE SET content=EXCLUDED.content",
    [relative(file), bytes],
    () => publish(file, bytes)
  );
}

async function remove(file, recursive = false) {
  if (!enabled()) return fs.rmSync(file, { force: true, recursive });
  const key = relative(file);
  await mutate(
    "DELETE FROM chatbot_storage.files WHERE path=$1 OR ($2 AND starts_with(path,$1||'/'))",
    [key, recursive],
    () => fs.rmSync(file, { force: true, recursive })
  );
}

async function move(from, to) {
  if (!enabled()) return fs.renameSync(from, to);
  if (path.resolve(from) === path.resolve(to)) return;
  await mutate(
    "WITH moved AS (DELETE FROM chatbot_storage.files WHERE path=$1 AND content IS NOT NULL RETURNING content) " +
      "INSERT INTO chatbot_storage.files(path,content) SELECT $2,content FROM moved ON CONFLICT(path) DO UPDATE SET content=EXCLUDED.content RETURNING content",
    [relative(from), relative(to)],
    (result) => {
      if (result.rowCount !== 1) throw Error("Missing managed source document");
      publish(to, result.rows[0].content);
      fs.rmSync(from, { force: true });
    }
  );
}

async function directory(folder) {
  if (!enabled()) return fs.mkdirSync(folder, { recursive: true });
  await mutate(
    "INSERT INTO chatbot_storage.files(path,content) VALUES ($1,NULL) ON CONFLICT DO NOTHING",
    [relative(folder)],
    () => fs.mkdirSync(folder, { recursive: true })
  );
}

// Publish a complete imported directory as one database transaction. Acknowledged
// directory changes can then be recovered even if the container disappears.
async function replaceTree(staging, target) {
  const key = relative(target);
  const a = path.resolve(staging), b = path.resolve(target);
  if (a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep))
    throw Error("Overlapping storage paths");
  const client = await database().connect();
  try {
    await client.query("SELECT pg_advisory_lock(680713521)");
    await client.query("BEGIN");
    await client.query("DELETE FROM chatbot_storage.files WHERE path=$1 OR starts_with(path,$1||'/')", [key]);
    async function record(source, name) {
      const entry = fs.lstatSync(source);
      if (!entry.isFile() && !entry.isDirectory()) throw Error("Unexpected storage entry");
      await client.query("INSERT INTO chatbot_storage.files(path,content) VALUES ($1,$2)", [
        name, entry.isFile() ? fs.readFileSync(source) : null,
      ]);
      if (entry.isDirectory()) {
        for (const child of fs.readdirSync(source))
          await record(path.join(source, child), name + "/" + child);
      }
    }
    await record(staging, key);
    await client.query("COMMIT");
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(staging, target, { recursive: true });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(680713521)");
      client.release();
    } catch (error) { client.release(true); }
  }
}

async function relocate(from, to) {
  const source = relative(from), target = relative(to);
  if (source === target) return;
  if (target.startsWith(source + "/") || source.startsWith(target + "/"))
    throw Error("Overlapping storage paths");
  if (fs.existsSync(to) && (fs.statSync(from).isDirectory() !== fs.statSync(to).isDirectory()
      || (fs.statSync(to).isDirectory() && fs.readdirSync(to).length)))
    throw Error("Destination is incompatible");
  await mutate(
    "WITH moved AS (DELETE FROM chatbot_storage.files WHERE path=$1 OR starts_with(path,$1||'/') RETURNING path,content) " +
      "INSERT INTO chatbot_storage.files(path,content) SELECT $2||substr(path,length($1)+1),content FROM moved " +
      "ON CONFLICT(path) DO UPDATE SET content=excluded.content",
    [source, target],
    (result) => {
      if (!result.rowCount) throw Error("Missing stored source");
      fs.renameSync(from, to);
    }
  );
}

async function restore() {
  if (!enabled()) return;
  const root = path.resolve(process.env.STORAGE_DIR);
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(680713521)");
    const { rows } = await client.query(
      "SELECT path FROM chatbot_storage.files ORDER BY path"
    );
    const keys = new Set(rows.map((r) => r.path));
    for (const key of keys) {
      const file = path.join(root, key);
      if (relative(file, true) !== key) throw Error("Invalid stored document");
      const row = await client.query(
        "SELECT content FROM chatbot_storage.files WHERE path=$1",
        [key]
      );
      if (row.rows[0].content === null) fs.mkdirSync(file, { recursive: true });
      else publish(file, row.rows[0].content, true);
    }
    function clearStale(directory) {
      if (!fs.existsSync(directory)) return;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          clearStale(file);
          if (!keys.has(relative(file)) && !fs.readdirSync(file).length)
            fs.rmdirSync(file);
        } else if (!keys.has(relative(file))) fs.unlinkSync(file);
      }
    }
    for (const folder of roots) {
      clearStale(path.join(root, folder));
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { enabled, write, remove, move, directory, restore, replaceTree, relocate };
