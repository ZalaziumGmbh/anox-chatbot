const express = require("express");
const bodyParser = require("body-parser");

// Request bodies are parsed before routing and therefore before authentication, so
// this is what any anonymous client can make the server hold in memory. It is ample
// for logins, settings, prompts, document lists and the public embed chat.
const DEFAULT_BODY_LIMIT = "1mb";

// Chat messages with inline images, documents sent as text and embedding batches.
const LARGE_BODY_LIMIT = "50mb";

// POST routes that accept bodies up to the large limit. The default parsers leave
// their bodies unread. Each of these routes lists `largeRequestBody` in its middleware
// after its authentication checks, so only authenticated requests get the large limit.
const LARGE_BODY_ROUTES = [
  "/api/workspace/:slug/stream-chat",
  "/api/workspace/:slug/thread/:threadSlug/stream-chat",
  "/api/browser-extension/embed-content",
  "/api/browser-extension/upload-content",
  "/api/browser-extension/stream-chat",
  "/api/v1/workspace/:slug/chat",
  "/api/v1/workspace/:slug/stream-chat",
  "/api/v1/workspace/:slug/thread/:threadSlug/chat",
  "/api/v1/workspace/:slug/thread/:threadSlug/stream-chat",
  "/api/v1/openai/chat/completions",
  "/api/v1/openai/embeddings",
  "/api/v1/document/raw-text",
];

function bodyParsers(limit) {
  return [
    bodyParser.text({ limit }),
    bodyParser.json({ limit }),
    bodyParser.urlencoded({ limit, extended: true }),
  ];
}

function rejectInvalidBody(error, _request, response, _next) {
  if (error?.type === "entity.too.large")
    return response.status(413).json({ error: "Request payload too large." });
  if (error instanceof SyntaxError && "body" in error)
    return response.status(400).json({ error: "Malformed request body." });
  return response.status(400).json({ error: "Invalid request body." });
}

/** Parses every request body up to the default limit, except on large body routes. */
const defaultRequestBody = express.Router();
defaultRequestBody.post(LARGE_BODY_ROUTES, (_request, _response, next) =>
  next("router")
);
defaultRequestBody.use(bodyParsers(DEFAULT_BODY_LIMIT), rejectInvalidBody);

/** Route middleware for the large body routes; place it after the authentication checks. */
const largeRequestBody = [...bodyParsers(LARGE_BODY_LIMIT), rejectInvalidBody];

module.exports = { LARGE_BODY_ROUTES, defaultRequestBody, largeRequestBody };
