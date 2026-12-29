"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { createRequire } = require("node:module");
// Keep generated documents in temporary storage even in a configured devcontainer.
process.env.NODE_ENV = "test";
delete process.env.CHATBOT_FILE_BACKEND;
const collector = createRequire(path.resolve(__dirname, "../../collector/index.js"));
// The platform binary is optional at install time but required for document search.
const search = require("node:child_process").execFileSync(
  require("@vscode/ripgrep").rgPath,
  ["--fixed-strings", "--", "Grüße", "-"],
  { input: "Other\nGrüße\n", encoding: "utf8", timeout: 5000 }
);
assert.equal(search.trim(), "Grüße");
for (const part of ["server", "collector"]) {
  const scoped = createRequire(path.resolve(__dirname, "../..", part, "index.js"));
  const lock = fs.readFileSync(path.resolve(__dirname, "../..", part, "yarn.lock"), "utf8");
  for (const name of ["expr-eval", "extract-zip"]) {
    assert.throws(() => scoped.resolve(name), { code: "MODULE_NOT_FOUND" });
    assert.doesNotMatch(lock, new RegExp(`^"?${name}@`, "m"));
  }
  // Known ONNX wire data exercises generated v6 bindings against patched v7.
  const { onnx } = scoped("onnx-proto");
  const wire = Buffer.from("0809120973796e7468657469633a0b120973796e746865746963", "hex");
  const model = onnx.ModelProto.decode(wire);
  assert.equal(String(model.irVersion), "9");
  assert.equal(model.producerName, "synthetic");
  assert.equal(model.graph.name, "synthetic");
  assert.deepEqual(Buffer.from(onnx.ModelProto.encode(model).finish()), wire);
}
async function verifyOfficeImports() {
  const Zip = require("adm-zip");
  const PptxGenJS = require("pptxgenjs");
  const { Document, Packer, Paragraph } = require("docx");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "office-security-"));
  const originalStorage = process.env.STORAGE_DIR;
  process.env.STORAGE_DIR = directory;
  try {
    const asDocx = collector("./processSingleFile/convert/asDocx");
    const asOffice = collector("./processSingleFile/convert/asOfficeMime");
    const text = "Synthetic Grüße";
    const doc = new Document({ sections: [{ children: [new Paragraph(text)] }] });
    fs.writeFileSync(path.join(directory, "test.docx"), await Packer.toBuffer(doc));

    const png = await require("sharp")({
      create: { width: 8, height: 4, channels: 3, background: "blue" },
    }).png().toBuffer();
    const { imageSize } = await import("image-size");
    const { width, height } = imageSize(png);
    assert.deepEqual([width, height], [8, 4]);
    const deck = new PptxGenJS();
    const slide = deck.addSlide();
    slide.addText(text, { x: 1, y: 1, w: 4, h: 1 });
    slide.addImage({ data: "data:image/png;base64," + png.toString("base64"), x: 1, y: 2, w: 2, h: 1 });
    await deck.writeFile({ fileName: path.join(directory, "test.pptx") });

    for (const [extension, body] of Object.entries({
      odt: `<office:text><text:p>${text}</text:p></office:text>`,
      odp: `<office:presentation><draw:page><draw:frame><draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame></draw:page></office:presentation>`,
    })) {
      const archive = new Zip();
      archive.addFile("content.xml", Buffer.from(
        `<office:document-content xmlns:office="urn:office" xmlns:draw="urn:draw" xmlns:text="urn:text"><office:body>${body}</office:body></office:document-content>`
      ));
      archive.writeZip(path.join(directory, `test.${extension}`));
    }

    for (const ext of ["docx", "pptx", "odt", "odp"]) {
      const read = ext === "docx" ? asDocx : asOffice;
      const filename = `test.${ext}`;
      const result = await read({ filename, fullFilePath: path.join(directory, filename) });
      assert.equal(result.success, true, filename);
      const content = result.documents[0].pageContent.trim();
      assert.equal(content.split("\n")[0], text);
      assert.doesNotMatch(content, /\[Image:/);
    }
  } finally {
    if (originalStorage === undefined) delete process.env.STORAGE_DIR;
    else process.env.STORAGE_DIR = originalStorage;
    fs.rmSync(directory, { recursive: true, force: true });
  }
  console.log("PASS dependency checks, ONNX compatibility and DOCX/PPTX/ODT/ODP imports");
}
async function verifyUploadParser() {
  // Keep a vulnerable parser's synchronous loop bounded in its own process.
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const program = `
    const assert = require("node:assert/strict");
    const http = require("node:http");
    const multer = require("multer");
    const upload = multer({limits: {fieldArrayIndexLimit: 0}}).single("file");
    const server = http.createServer((req, res) => upload(req, res, (error) => {
      res.writeHead(error ? 400 : 200, {"Content-Type": "application/json"});
      res.end(JSON.stringify(error ? {denied: true} : {
        greeting: req.body.greeting,
        file: req.file?.buffer.toString("utf8"),
      }));
    }));
    (async () => {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      const url = "http://127.0.0.1:" + server.address().port;
      const valid = new FormData();
      valid.append("greeting", "Synthetic Grüße");
      valid.append("file", new Blob(["Synthetic file"]), "synthetic.txt");
      const accepted = await fetch(url, {method: "POST", body: valid});
      assert.equal(accepted.status, 200);
      assert.deepEqual(await accepted.json(), {greeting: "Synthetic Grüße", file: "Synthetic file"});
      for (const index of ["1", "4294967294"]) {
        const malformed = new FormData();
        malformed.append("items[" + index + "]", "synthetic");
        malformed.append("items[label]", "synthetic");
        assert.equal((await fetch(url, {method: "POST", body: malformed})).status, 400);
      }
      const next = new FormData(); next.append("greeting", "Still responsive");
      assert.equal((await fetch(url, {method: "POST", body: next})).status, 200);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    })().catch(error => { console.error(error); process.exit(1); });
  `;
  await promisify(execFile)(process.execPath, ["-e", program], {
    cwd: path.resolve(__dirname, ".."), timeout: 5000,
  });
  console.log("PASS multipart file/Unicode upload and bounded malformed-field rejection");
}
async function verifyClientDependencies() {
  // Exercise the interfaces used by the pinned clients without sending any traces.
  for (const part of ["server", "collector"]) {
    const scoped = createRequire(path.resolve(__dirname, "../..", part, "index.js"));
    const { LangChainTracer } = scoped("@langchain/core/tracers/tracer_langchain");
    const { RunnableLambda } = scoped("@langchain/core/runnables");
    const events = [];
    const tracer = new LangChainTracer({
      projectName: "synthetic",
      client: {
        createRun: async (run) => events.push(["start", run.id]),
        updateRun: async (id) => events.push(["end", id]),
      },
    });
    const plusOne = RunnableLambda.from((n) => n + 1);
    assert.equal(await plusOne.invoke(2, { callbacks: [tracer] }), 3);
    assert.deepEqual(events.map(([action]) => action), ["start", "end"]);
    assert.equal(events[0][1], events[1][1]);
    const { zodResponseFormat } = scoped("openai/helpers/zod");
    const z = scoped("zod");
    const format = zodResponseFormat(z.object({ title: z.string() }), "test");
    assert.equal(format.json_schema.schema.properties.title.type, "string");
  }
  const { htmlToText } = collector("html-to-text");
  const { parse } = collector("node-html-parser");
  const { JSDOM } = require("jsdom");
  const html = '<article><p>Tea &amp; Kaffee</p></article>';
  assert.equal(htmlToText(html), "Tea & Kaffee");
  assert.equal(parse(html).querySelector("article > p").text, "Tea & Kaffee");
  assert.equal(JSDOM.fragment(html).querySelector("article > p").textContent, "Tea & Kaffee");

  // The streaming reader, unlike the regular workbook reader, uses unzipper.
  const Excel = require("exceljs");
  const book = new Excel.Workbook();
  book.addWorksheet("Test").addRow(["Hello", "Grüße"]);
  const input = require("node:stream").Readable.from([await book.xlsx.writeBuffer()]);
  const rows = [];
  for await (const sheet of new Excel.stream.xlsx.WorkbookReader(input)) {
    for await (const row of sheet) rows.push(row.values.slice(1));
  }
  assert.deepEqual(rows, [["Hello", "Grüße"]]);
  console.log("PASS model callbacks, structured output, HTML and streamed workbook");
}
Promise.resolve()
  .then(verifyUploadParser)
  .then(verifyOfficeImports)
  .then(verifyClientDependencies)
  .catch((error) => { console.error(error); process.exitCode = 1; });
