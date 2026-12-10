/* eslint-env jest */
// Upstream code that changes files under the managed storage roots must go through
// utils/files/postgres. Otherwise a restart restores the old state from the database.
const fs = require("fs");
const os = require("os");
const path = require("path");

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-callers-"));
process.env.STORAGE_DIR = storageDir;

jest.mock("../../../utils/prisma", () => ({}));
jest.mock("../../../utils/files/postgres", () => ({
  move: jest.fn(async () => {}),
  write: jest.fn(async () => {}),
}));

const managedFiles = require("../../../utils/files/postgres");
const {
  documentsPath,
  directUploadsPath,
} = require("../../../utils/files");
const {
  WorkspaceParsedFiles,
} = require("../../../models/workspaceParsedFiles");
const { updateSourceDocument } = require("../../../jobs/helpers");

afterEach(() => jest.restoreAllMocks());
afterAll(() => fs.rmSync(storageDir, { recursive: true, force: true }));

describe("WorkspaceParsedFiles.moveToDocuments", () => {
  it("moves the parsed upload into custom-documents through the managed storage", async () => {
    fs.mkdirSync(directUploadsPath, { recursive: true });
    const sourceFile = path.join(directUploadsPath, "upload.json");
    fs.writeFileSync(sourceFile, "{}");
    jest
      .spyOn(WorkspaceParsedFiles, "get")
      .mockResolvedValue({ metadata: JSON.stringify({ location: "upload.json" }) });
    jest.spyOn(WorkspaceParsedFiles, "delete").mockResolvedValue(true);

    const location = await WorkspaceParsedFiles.moveToDocuments(null, 1, { id: 2 });

    expect(location).toBe("custom-documents/upload.json");
    expect(managedFiles.move).toHaveBeenCalledWith(
      sourceFile,
      path.join(documentsPath, "custom-documents", "upload.json")
    );
  });
});

describe("updateSourceDocument", () => {
  it("writes the refreshed document through the managed storage", async () => {
    const written = await updateSourceDocument("custom-documents/page.json", {
      pageContent: "refreshed",
    });

    expect(written).toBe(true);
    expect(managedFiles.write).toHaveBeenCalledWith(
      path.join(documentsPath, "custom-documents", "page.json"),
      JSON.stringify({ pageContent: "refreshed" }, null, 4)
    );
  });

  it("refuses paths outside the documents folder", async () => {
    managedFiles.write.mockClear();
    expect(await updateSourceDocument("../outside.json", {})).toBe(false);
    expect(managedFiles.write).not.toHaveBeenCalled();
  });
});
