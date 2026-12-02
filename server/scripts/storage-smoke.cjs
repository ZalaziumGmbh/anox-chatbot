const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Client } = require("pg");
const files = require("../utils/files/postgres");

async function main() {
  assert.equal(process.env.SYNTHETIC_TEST, "1");
  const root = process.env.STORAGE_DIR;
  const db = new Client({ connectionString: process.env.ANOX_CHATBOT_DATABASE_URL });
  await db.connect();
  try {
    await db.query("CREATE SCHEMA chatbot_storage");
    await db.query("CREATE TABLE chatbot_storage.files(path text PRIMARY KEY, content bytea)");
    const file = (name) => path.join(root, name);
    fs.mkdirSync(file("models/offline"), { recursive: true });
    fs.writeFileSync(file("models/offline/weights"), Buffer.from([8, 0, 3]));
    execFileSync(process.execPath, [path.join(__dirname, "transfer-files.cjs")]);
    await files.write(file("plugins/agent-flows/example.json"), "{}");
    const directory = file("anythingllm-fs/working");
    await files.directory(directory);
    await files.write(path.join(directory, "one"), "example");
    const copy = file("anythingllm-fs/copied");
    await files.replaceTree(directory, copy);
    await files.relocate(copy, file("anythingllm-fs/renamed"));
    await files.remove(directory, true);
    await assert.rejects(files.write(file("models/offline/weights"), "unexpected"));
    fs.rmSync(root, { recursive: true });
    fs.mkdirSync(root);
    await files.restore();
    assert.deepEqual(fs.readFileSync(file("models/offline/weights")), Buffer.from([8, 0, 3]));
    assert.equal(fs.readFileSync(file("plugins/agent-flows/example.json"), "utf8"), "{}");
    assert.equal(fs.readFileSync(file("anythingllm-fs/renamed/one"), "utf8"), "example");
    assert.ok(!fs.existsSync(directory) && !fs.existsSync(copy));
  } finally {
    await db.end();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
