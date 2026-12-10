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

const MEGABYTE = 1024 * 1024;
const JSON_WRAPPER_LENGTH = '{"message":""}'.length;
const jsonOfSize = (bytes) =>
  JSON.stringify({ message: "x".repeat(bytes - JSON_WRAPPER_LENGTH) });

describe("request body limits", () => {
  let server;
  let port;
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

  function send(route, { body, contentType = "application/json", token } = {}) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(body ?? "");
      const request = http.request(
        {
          host: "127.0.0.1",
          port,
          path: route,
          method: "POST",
          headers: {
            "Content-Type": contentType,
            "Content-Length": payload.length,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString() || "null"),
            })
          );
        }
      );
      request.on("error", reject);
      request.end(payload);
    });
  }

  beforeAll(async () => {
    const app = express();
    app.use(defaultRequestBody);
    app.post("/api/request-token", recordBody);
    app.post("/api/embed/:embedId/stream-chat", recordBody);
    app.post(
      "/api/workspace/:slug/stream-chat",
      [syntheticAuthentication, largeRequestBody],
      recordBody
    );
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    port = server.address().port;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    handledBodies.length = 0;
    bodiesSeenByAuthentication.length = 0;
  });

  test("parses small JSON and text bodies on every route", async () => {
    const json = await send("/api/request-token", {
      body: JSON.stringify({ username: "synthetic" }),
    });
    const text = await send("/api/request-token", {
      body: JSON.stringify({ username: "synthetic" }),
      contentType: "text/plain",
    });
    expect([json.status, text.status]).toEqual([200, 200]);
    expect(handledBodies).toEqual([
      { username: "synthetic" },
      '{"username":"synthetic"}',
    ]);
  });

  test("rejects bodies above the default limit before routing", async () => {
    for (const route of [
      "/api/request-token",
      "/api/embed/synthetic/stream-chat",
    ]) {
      const response = await send(route, { body: jsonOfSize(2 * MEGABYTE) });
      expect(response).toEqual({
        status: 413,
        body: { error: "Request payload too large." },
      });
    }
    expect(handledBodies).toHaveLength(0);
  });

  test("rejects malformed JSON", async () => {
    const response = await send("/api/request-token", { body: "{bad" });
    expect(response).toEqual({
      status: 400,
      body: { error: "Malformed request body." },
    });
  });

  test("leaves a large route's body unread until authentication passed", async () => {
    const response = await send("/api/workspace/synthetic/stream-chat", {
      body: jsonOfSize(2 * MEGABYTE),
    });
    expect(response.status).toBe(401);
    expect(bodiesSeenByAuthentication).toEqual([undefined]);
    expect(handledBodies).toHaveLength(0);
  });

  test("accepts large JSON and text bodies on a large route after authentication", async () => {
    const json = await send("/api/workspace/synthetic/stream-chat", {
      body: jsonOfSize(20 * MEGABYTE),
      token: "valid",
    });
    const text = await send("/api/workspace/synthetic/stream-chat", {
      body: jsonOfSize(2 * MEGABYTE),
      contentType: "text/plain",
      token: "valid",
    });
    expect([json.status, text.status]).toEqual([200, 200]);
    expect(handledBodies[0].message).toHaveLength(
      20 * MEGABYTE - JSON_WRAPPER_LENGTH
    );
    expect(typeof handledBodies[1]).toBe("string");
    expect(handledBodies[1]).toHaveLength(2 * MEGABYTE);
  });

  test("rejects bodies above the large limit and malformed JSON on a large route", async () => {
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
  });
});

describe("large body route wiring", () => {
  const AUTHENTICATION = [
    validatedRequest,
    validApiKey,
    validBrowserExtensionApiKey,
  ];
  const ENDPOINT_MODULES = [
    ["../../../endpoints/chat", "chatEndpoints"],
    ["../../../endpoints/browserExtension", "browserExtensionEndpoints"],
    ["../../../endpoints/api/workspace", "apiWorkspaceEndpoints"],
    ["../../../endpoints/api/workspaceThread", "apiWorkspaceThreadEndpoints"],
    ["../../../endpoints/api/openai", "apiOpenAICompatibleEndpoints"],
    ["../../../endpoints/api/document", "apiDocumentEndpoints"],
  ];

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
    for (const [modulePath, registration] of ENDPOINT_MODULES)
      require(modulePath)[registration](recorder);
    return routes;
  }

  test("every large body route parses its body only after authentication", () => {
    const routes = registeredRoutes();
    for (const largeRoute of LARGE_BODY_ROUTES) {
      const route = largeRoute.replace(/^\/api/, "");
      const matches = routes.filter(
        (registered) =>
          registered.method === "post" && registered.route === route
      );
      expect({ route, count: matches.length }).toEqual({ route, count: 1 });
      const { handlers } = matches[0];
      const parserStart = handlers.indexOf(largeRequestBody[0]);
      expect(
        handlers.slice(parserStart, parserStart + largeRequestBody.length)
      ).toEqual(largeRequestBody);
      expect(AUTHENTICATION).toContain(handlers[0]);
    }
  });

  test("no other route uses the large body parser", () => {
    const listed = LARGE_BODY_ROUTES.map((route) =>
      route.replace(/^\/api/, "")
    );
    const usingLargeBodies = registeredRoutes()
      .filter((registered) => registered.handlers.includes(largeRequestBody[0]))
      .map((registered) => registered.route);
    expect(usingLargeBodies.sort()).toEqual([...listed].sort());
  });
});
