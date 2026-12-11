const express = require("express");
const bodyParser = require("body-parser");

// Request bodies are parsed before routing and therefore before authentication, so
// this is what any anonymous client can make the server hold in memory per request.
// It is ample for logins, settings, prompts, edited messages and the public embed chat.
const DEFAULT_BODY_LIMIT = "1mb";

// Chat messages with inline images, documents sent as text, embedding batches and
// complete document lists of large workspaces.
const LARGE_BODY_LIMIT = "50mb";

// Routes by HTTP method that accept bodies up to the large limit. The default parsers
// leave their bodies unread. Each of these routes lists `largeRequestBody` in its
// middleware after its authentication checks, so only authenticated requests get the
// large limit.
const LARGE_BODY_ROUTES = {
  post: [
    "/api/workspace/:slug/stream-chat",
    "/api/workspace/:slug/thread/:threadSlug/stream-chat",
    "/api/workspace/:slug/update-embeddings",
    "/api/system/local-files/by-docpaths",
    "/api/document/move-files",
    "/api/browser-extension/embed-content",
    "/api/browser-extension/upload-content",
    "/api/browser-extension/stream-chat",
    "/api/v1/workspace/:slug/chat",
    "/api/v1/workspace/:slug/stream-chat",
    "/api/v1/workspace/:slug/thread/:threadSlug/chat",
    "/api/v1/workspace/:slug/thread/:threadSlug/stream-chat",
    "/api/v1/workspace/:slug/update-embeddings",
    "/api/v1/openai/chat/completions",
    "/api/v1/openai/embeddings",
    "/api/v1/document/raw-text",
    "/api/v1/document/move-files",
  ],
  delete: ["/api/system/remove-documents", "/api/v1/system/remove-documents"],
};

function bodyParsers(limit) {
  return [
    bodyParser.text({ limit }),
    bodyParser.json({ limit }),
    bodyParser.urlencoded({ limit, extended: true }),
  ];
}

// Express treats a middleware as an error handler only when it declares four
// parameters, so `_next` must stay even though it is unused.
function rejectInvalidBody(error, _request, response, _next) {
  if (error?.type === "entity.too.large")
    return response.status(413).json({ error: "Request payload too large." });
  if (error instanceof SyntaxError && "body" in error)
    return response.status(400).json({ error: "Malformed request body." });
  return response.status(400).json({ error: "Invalid request body." });
}

/** Parses every request body up to the default limit, except on large body routes. */
const defaultRequestBody = express.Router();
for (const [method, routes] of Object.entries(LARGE_BODY_ROUTES)) {
  // Express matches an empty path list against every path.
  if (routes.length === 0) continue;
  defaultRequestBody[method](routes, (_request, _response, next) =>
    next("router")
  );
}
defaultRequestBody.use(bodyParsers(DEFAULT_BODY_LIMIT), rejectInvalidBody);

/** Route middleware for the large body routes; place it after the authentication checks. */
const largeRequestBody = [...bodyParsers(LARGE_BODY_LIMIT), rejectInvalidBody];

module.exports = { LARGE_BODY_ROUTES, defaultRequestBody, largeRequestBody };
