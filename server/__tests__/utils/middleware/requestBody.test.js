/* eslint-env jest */
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");

// Loading the endpoint modules resolves storage paths and creates an EncryptionManager.
// A synthetic key and salt keep it from writing a generated pair into server/.env.
const temporaryStorage = process.env.STORAGE_DIR
  ? null
  : fs.mkdtempSync(path.join(os.tmpdir(), "request-body-test-"));
if (temporaryStorage) process.env.STORAGE_DIR = temporaryStorage;
process.env.SIG_KEY ||= "synthetic-test-key";
process.env.SIG_SALT ||= "synthetic-test-salt";
afterAll(() => {
  if (temporaryStorage)
    fs.rmSync(temporaryStorage, { recursive: true, force: true });
});
// The real module fetches models.dev and writes a cache as soon as it is loaded.
jest.mock("../../../utils/helpers/modelPricing", () => ({
  MODEL_PRICING: {},
  addCostToMetrics: jest.fn(),
  addChatCostToMetrics: jest.fn(),
}));

const {
  LARGE_BODY_ROUTES,
  defaultRequestBody,
  largeRequestBody,
} = require("../../../utils/middleware/requestBody");
const {
  validatedRequest,
} = require("../../../utils/middleware/validatedRequest");
const { validApiKey } = require("../../../utils/middleware/validApiKey");
const {
  validBrowserExtensionApiKey,
} = require("../../../utils/middleware/validBrowserExtensionApiKey");

const SERVER_ROOT = path.resolve(__dirname, "../../..");
const MEGABYTE = 1024 * 1024;
const LARGE_PAYLOAD_TIMEOUT_MS = 30000;
const JSON_WRAPPER_LENGTH = '{"message":""}'.length;
const jsonOfSize = (bytes) =>
  JSON.stringify({ message: "x".repeat(bytes - JSON_WRAPPER_LENGTH) });
const FORM = "application/x-www-form-urlencoded";

describe("request body limits", () => {
  let server;
  let port;
  // Keeps the connection open after a reply, so the client can finish uploading a
  // body the server answered without reading.
  const agent = new http.Agent({ keepAlive: true });
  const handledBodies = [];
  const bodiesSeenByAuthentication = [];

  // Stands in for the real authentication middleware of a large body route.
  function syntheticAuthentication(request, response, next) {
    bodiesSeenByAuthentication.push(request.body);
    if (request.header("Authorization") !== "Bearer valid")
      return response.status(401).json({ error: "Unauthorized" });
    next();
  }

  function recordBody(request, response) {
    handledBodies.push(request.body);
    response.status(200).json({ ok: true });
  }

  /** Sends a body with Content-Length, or chunked without a length when `chunked` is set. */
  function send(
    route,
    {
      body = "",
      method = "POST",
      contentType = "application/json",
      token,
      chunked = false,
    } = {}
  ) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(body);
      const request = http.request(
        {
          agent,
          host: "127.0.0.1",
          port,
          path: route,
          method,
          headers: {
            "Content-Type": contentType,
            // Node does not chunk DELETE bodies by default, so set it explicitly.
            ...(chunked
              ? { "Transfer-Encoding": "chunked" }
              : { "Content-Length": payload.length }),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            try {
              resolve({ status: response.statusCode, body: JSON.parse(text) });
            } catch {
              reject(
                new Error(`Non-JSON reply ${response.statusCode}: ${text}`)
              );
            }
          });
        }
      );
      request.on("error", reject);
      if (!chunked) return request.end(payload);
      for (let offset = 0; offset < payload.length; offset += 64 * 1024)
        request.write(payload.subarray(offset, offset + 64 * 1024));
      request.end();
    });
  }

  beforeAll(async () => {
    const app = express();
    app.use(defaultRequestBody);
    app.post("/api/request-token", recordBody);
    app.post("/api/embed/:embedId/stream-chat", recordBody);
    app.put("/api/workspace/:slug/stream-chat", recordBody);
    app.post(
      "/api/workspace/:slug/stream-chat",
      [syntheticAuthentication, largeRequestBody],
      recordBody
    );
    app.delete(
      "/api/system/remove-documents",
      [syntheticAuthentication, largeRequestBody],
      recordBody
    );
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    port = server.address().port;
  });

  afterAll(() => {
    agent.destroy();
    return new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    handledBodies.length = 0;
    bodiesSeenByAuthentication.length = 0;
  });

  test("parses small JSON, text and form bodies on a default route", async () => {
    const replies = [
      await send("/api/request-token", { body: '{"username":"synthetic"}' }),
      await send("/api/request-token", {
        body: '{"username":"synthetic"}',
        contentType: "text/plain",
      }),
      await send("/api/request-token", {
        body: "username=synthetic",
        contentType: FORM,
      }),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200]);
    expect(handledBodies).toEqual([
      { username: "synthetic" },
      '{"username":"synthetic"}',
      { username: "synthetic" },
    ]);
  });

  test("rejects bodies above the default limit before routing", async () => {
    const oversized = [
      ["/api/request-token", { body: jsonOfSize(2 * MEGABYTE) }],
      ["/api/request-token", { body: jsonOfSize(2 * MEGABYTE), chunked: true }],
      [
        "/api/request-token",
        { body: `username=${"x".repeat(2 * MEGABYTE)}`, contentType: FORM },
      ],
      ["/api/embed/synthetic/stream-chat", { body: jsonOfSize(2 * MEGABYTE) }],
      // Only the listed method of a large body route skips the default limit.
      [
        "/api/workspace/synthetic/stream-chat",
        { body: jsonOfSize(2 * MEGABYTE), method: "PUT", token: "valid" },
      ],
    ];
    for (const [route, options] of oversized) {
      const reply = await send(route, options);
      expect(reply).toEqual({
        status: 413,
        body: { error: "Request payload too large." },
      });
    }
    expect(handledBodies).toHaveLength(0);
  });

  test("rejects malformed JSON", async () => {
    const reply = await send("/api/request-token", { body: "{bad" });
    expect(reply).toEqual({
      status: 400,
      body: { error: "Malformed request body." },
    });
  });

  test("leaves a large route's body unread until authentication passed", async () => {
    for (const chunked of [false, true]) {
      const reply = await send("/api/workspace/synthetic/stream-chat", {
        body: jsonOfSize(2 * MEGABYTE),
        chunked,
      });
      expect(reply.status).toBe(401);
    }
    expect(bodiesSeenByAuthentication).toEqual([undefined, undefined]);
    expect(handledBodies).toHaveLength(0);
  });

  test(
    "accepts large bodies on large routes after authentication",
    async () => {
      const replies = [
        await send("/api/workspace/synthetic/stream-chat", {
          body: jsonOfSize(20 * MEGABYTE),
          token: "valid",
        }),
        await send("/api/workspace/synthetic/stream-chat", {
          body: jsonOfSize(2 * MEGABYTE),
          contentType: "text/plain",
          token: "valid",
        }),
        await send("/api/system/remove-documents", {
          body: jsonOfSize(2 * MEGABYTE),
          method: "DELETE",
          token: "valid",
          chunked: true,
        }),
      ];
      expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200]);
      expect(handledBodies[0].message).toHaveLength(
        20 * MEGABYTE - JSON_WRAPPER_LENGTH
      );
      expect(typeof handledBodies[1]).toBe("string");
      expect(handledBodies[1]).toHaveLength(2 * MEGABYTE);
      expect(handledBodies[2].message).toHaveLength(
        2 * MEGABYTE - JSON_WRAPPER_LENGTH
      );
    },
    LARGE_PAYLOAD_TIMEOUT_MS
  );

  test(
    "rejects bodies above the large limit and malformed JSON on a large route",
    async () => {
      const tooLarge = await send("/api/workspace/synthetic/stream-chat", {
        body: jsonOfSize(51 * MEGABYTE),
        token: "valid",
      });
      const malformed = await send("/api/workspace/synthetic/stream-chat", {
        body: "{bad",
        token: "valid",
      });
      expect(tooLarge).toEqual({
        status: 413,
        body: { error: "Request payload too large." },
      });
      expect(malformed).toEqual({
        status: 400,
        body: { error: "Malformed request body." },
      });
      expect(handledBodies).toHaveLength(0);
    },
    LARGE_PAYLOAD_TIMEOUT_MS
  );
});

describe("large body route wiring", () => {
  const AUTHENTICATION = [
    validatedRequest,
    validApiKey,
    validBrowserExtensionApiKey,
  ];
  // Every endpoint module that uses `largeRequestBody`, with its registration function.
  const ENDPOINT_MODULES = {
    "endpoints/chat.js": "chatEndpoints",
    "endpoints/system.js": "systemEndpoints",
    "endpoints/workspaces.js": "workspaceEndpoints",
    "endpoints/document.js": "documentEndpoints",
    "endpoints/browserExtension.js": "browserExtensionEndpoints",
    "endpoints/api/workspace/index.js": "apiWorkspaceEndpoints",
    "endpoints/api/workspaceThread/index.js": "apiWorkspaceThreadEndpoints",
    "endpoints/api/openai/index.js": "apiOpenAICompatibleEndpoints",
    "endpoints/api/document/index.js": "apiDocumentEndpoints",
    "endpoints/api/system/index.js": "apiSystemEndpoints",
  };
  const SKIPPED_DIRECTORIES = new Set([
    "node_modules",
    "__tests__",
    "storage",
    "public",
  ]);

  function sourceFiles(directory) {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) => {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory())
          return SKIPPED_DIRECTORIES.has(entry.name)
            ? []
            : sourceFiles(entryPath);
        return /\.(c|m)?js$/.test(entry.name) ? [entryPath] : [];
      });
  }

  const relativeSources = (pattern, directory = SERVER_ROOT) =>
    sourceFiles(directory)
      .filter((file) => pattern.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(SERVER_ROOT, file))
      .sort();

  // Records every route registration instead of serving it.
  function registeredRoutes() {
    const routes = [];
    const recorder = new Proxy(
      {},
      {
        get:
          (_target, method) =>
          (route, ...handlers) =>
            routes.push({ method, route, handlers: handlers.flat(Infinity) }),
      }
    );
    for (const [file, registration] of Object.entries(ENDPOINT_MODULES))
      require(path.join(SERVER_ROOT, file))[registration](recorder);
    return routes;
  }

  const listedRoutes = () =>
    Object.entries(LARGE_BODY_ROUTES).flatMap(([method, routes]) =>
      routes.map((route) => `${method} ${route.replace(/^\/api/, "")}`)
    );

  test("every large body route parses its body only after authentication", () => {
    const routes = registeredRoutes();
    for (const listed of listedRoutes()) {
      const matches = routes.filter(
        (registered) => `${registered.method} ${registered.route}` === listed
      );
      expect({ listed, count: matches.length }).toEqual({ listed, count: 1 });
      const { handlers } = matches[0];
      const parserStart = handlers.indexOf(largeRequestBody[0]);
      expect(
        handlers.slice(parserStart, parserStart + largeRequestBody.length)
      ).toEqual(largeRequestBody);
      expect(AUTHENTICATION).toContain(handlers[0]);
    }
  });

  test("only the listed routes use the large body parser", () => {
    expect(
      relativeSources(/largeRequestBody/, path.join(SERVER_ROOT, "endpoints"))
    ).toEqual(Object.keys(ENDPOINT_MODULES).sort());
    const usingLargeBodies = registeredRoutes()
      .filter((registered) => registered.handlers.includes(largeRequestBody[0]))
      .map((registered) => `${registered.method} ${registered.route}`);
    expect(usingLargeBodies.sort()).toEqual(listedRoutes().sort());
  });

  test("the server parses bodies only through these limits, before its routes", () => {
    // A source scan for the usual forms: body-parser and express.json() and the like.
    expect(
      relativeSources(
        /require\(["']body-parser["']\)|express["')]*\.(json|text|urlencoded|raw)\(/
      )
    ).toEqual([path.join("utils", "middleware", "requestBody.js")]);
    const serverIndex = fs.readFileSync(
      path.join(SERVER_ROOT, "index.js"),
      "utf8"
    );
    const parserMount = serverIndex.indexOf("app.use(defaultRequestBody);");
    expect(parserMount).toBeGreaterThan(-1);
    expect(parserMount).toBeLessThan(
      serverIndex.indexOf('app.use("/api", apiRouter);')
    );
  });
});
