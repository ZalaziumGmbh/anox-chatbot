const { LiteLLM } = require("../../../../utils/AiProviders/liteLLM");

const ORIGINAL_ENV = process.env;
const ORIGINAL_FETCH = global.fetch;
let keyNumber = 0;

/** LiteLLM /model/info as served for a key limited to these deployments. */
function mockModelInfo(deployments) {
  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: deployments }),
  }));
}

/** LiteLLM /model/info failing with this status. */
function mockModelInfoFailure(status) {
  global.fetch = jest.fn(async () => ({ ok: false, status, body: null }));
}

function deployment(modelName, maxInputTokens) {
  return {
    model_name: modelName,
    model_info: maxInputTokens ? { max_input_tokens: maxInputTokens } : {},
  };
}

/** Lines the window cache logged for failed lookups. */
function loggedLookupErrors() {
  return console.log.mock.calls.filter(([text]) =>
    text.includes("Error caching")
  );
}

/** Lets lookups started in the background run up to their next pending step. */
function settleBackgroundWork() {
  return new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  keyNumber += 1;
  // A new key is a new connection, so every test starts with an empty cache.
  process.env = {
    ...ORIGINAL_ENV,
    LITE_LLM_BASE_PATH: "http://litellm:4000",
    LITE_LLM_API_KEY: `sk-synthetic-test-key-${keyNumber}`,
    LITE_LLM_MODEL_PREF: "gpt-6-luna",
  };
  delete process.env.LITE_LLM_MODEL_TOKEN_LIMIT;
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  global.fetch = ORIGINAL_FETCH;
  jest.restoreAllMocks();
});

describe("LiteLLM context window", () => {
  it("uses the window LiteLLM reports for each model", async () => {
    mockModelInfo([
      deployment("gpt-6-luna", 922000),
      deployment("zalazium-fast", 229376),
    ]);
    await LiteLLM.cacheContextWindows(true);

    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
    expect(LiteLLM.promptWindowLimit("zalazium-fast")).toBe(229376);
    expect(global.fetch).toHaveBeenCalledWith(
      "http://litellm:4000/model/info",
      {
        headers: { Authorization: `Bearer sk-synthetic-test-key-${keyNumber}` },
        signal: expect.any(AbortSignal),
      }
    );
  });

  it("keeps the /v1 prefix of the base path and drops a trailing slash", async () => {
    process.env.LITE_LLM_BASE_PATH = "http://litellm:4000/v1/";
    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    await LiteLLM.cacheContextWindows(true);

    expect(global.fetch.mock.calls[0][0]).toBe(
      "http://litellm:4000/v1/model/info"
    );
  });

  it("uses the smallest window when a model has several deployments", async () => {
    mockModelInfo([
      deployment("anox-pro", 922000),
      deployment("anox-pro", 400000),
    ]);
    await LiteLLM.cacheContextWindows(true);

    expect(LiteLLM.promptWindowLimit("anox-pro")).toBe(400000);
  });

  it("lets the configured limit lower the reported window but never raise it", async () => {
    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    await LiteLLM.cacheContextWindows(true);

    process.env.LITE_LLM_MODEL_TOKEN_LIMIT = "100000";
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(100000);
    process.env.LITE_LLM_MODEL_TOKEN_LIMIT = "2000000";
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("falls back to the configured limit, then 4096, without a reported window", async () => {
    mockModelInfo([deployment("whisper", null)]);
    await LiteLLM.cacheContextWindows(true);

    expect(LiteLLM.promptWindowLimit("whisper")).toBe(4096);
    expect(LiteLLM.promptWindowLimit("unknown-model")).toBe(4096);
    process.env.LITE_LLM_MODEL_TOKEN_LIMIT = "32000";
    expect(LiteLLM.promptWindowLimit("unknown-model")).toBe(32000);
    process.env.LITE_LLM_MODEL_TOKEN_LIMIT = "not a number";
    expect(LiteLLM.promptWindowLimit("unknown-model")).toBe(4096);
  });

  it("treats a model list of null as loaded without windows", async () => {
    mockModelInfo(null);
    await LiteLLM.cacheContextWindows(true);
    // Loaded, so the chat neither waits nor asks again.
    await LiteLLM.ensureContextWindow("gpt-6-luna");

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(loggedLookupErrors()).toHaveLength(0);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(4096);
  });

  it("treats an answer without a model list as a failed lookup", async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ detail: "not a model list" }),
    }));
    await LiteLLM.cacheContextWindows(true);
    // Failed, so the chat right after it pauses instead of asking again.
    await LiteLLM.ensureContextWindow("gpt-6-luna");

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(loggedLookupErrors()).toHaveLength(1);
  });

  it("skips entries without a usable window", async () => {
    mockModelInfo([
      null,
      deployment("endless-model", "Infinity"),
      deployment("fraction-model", 0.5),
      deployment("constructor", 200000),
      deployment("gpt-6-luna", 922000),
    ]);
    await LiteLLM.cacheContextWindows(true);

    expect(LiteLLM.promptWindowLimit("endless-model")).toBe(4096);
    expect(LiteLLM.promptWindowLimit("fraction-model")).toBe(4096);
    expect(LiteLLM.promptWindowLimit("constructor")).toBe(200000);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("keeps working when LiteLLM refuses the model info", async () => {
    const body = { cancel: jest.fn() };
    global.fetch = jest.fn(async () => ({ ok: false, status: 401, body }));
    await LiteLLM.cacheContextWindows(true);

    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(4096);
    expect(body.cancel).toHaveBeenCalled();
    // Chats right after the failure neither ask again nor log the error again.
    await LiteLLM.ensureContextWindow("gpt-6-luna");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(loggedLookupErrors()).toHaveLength(1);
  });

  it("lets a forced refresh ask again during the wait after a failure", async () => {
    mockModelInfoFailure(503);
    await LiteLLM.cacheContextWindows(true);

    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    await LiteLLM.cacheContextWindows(true);

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("refreshes known windows in the background instead of holding the chat", async () => {
    const startedAt = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(startedAt);
    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    await LiteLLM.cacheContextWindows(true);

    let answerModelInfo;
    global.fetch = jest.fn(
      () => new Promise((resolve) => (answerModelInfo = resolve))
    );
    clock.mockReturnValue(startedAt + 6 * 60_000);
    // The proxy has not answered yet; chats go on with the known or configured window,
    // also for a model LiteLLM reports no window for.
    process.env.LITE_LLM_MODEL_TOKEN_LIMIT = "32000";
    await LiteLLM.ensureContextWindow("gpt-6-luna");
    await LiteLLM.ensureContextWindow("unreported-model");
    await settleBackgroundWork();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(32000);
    expect(LiteLLM.promptWindowLimit("unreported-model")).toBe(32000);
    delete process.env.LITE_LLM_MODEL_TOKEN_LIMIT;
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);

    answerModelInfo({
      ok: true,
      status: 200,
      json: async () => ({ data: [deployment("gpt-6-luna", 500000)] }),
    });
    await LiteLLM.cacheContextWindows();
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(500000);
  });

  it("pauses lookups after a failed background refresh", async () => {
    const startedAt = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(startedAt);
    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    await LiteLLM.cacheContextWindows(true);

    mockModelInfoFailure(503);
    clock.mockReturnValue(startedAt + 6 * 60_000);
    await LiteLLM.ensureContextWindow("gpt-6-luna");
    await settleBackgroundWork();
    clock.mockReturnValue(startedAt + 6 * 60_000 + 10_000);
    await LiteLLM.ensureContextWindow("gpt-6-luna");
    await settleBackgroundWork();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(loggedLookupErrors()).toHaveLength(1);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("holds the first chat after the pause for the retry of a failed boot lookup", async () => {
    const startedAt = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(startedAt);
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, body: null })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: [deployment("gpt-6-luna", 922000)] }),
      });
    await LiteLLM.cacheContextWindows(true);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(4096);

    clock.mockReturnValue(startedAt + 31_000);
    await LiteLLM.ensureContextWindow("gpt-6-luna");

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("ends the pause when the clock is set back after a failure", async () => {
    const startedAt = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(startedAt);
    mockModelInfoFailure(503);
    await LiteLLM.cacheContextWindows(true);

    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    clock.mockReturnValue(startedAt - 60 * 60_000);
    await LiteLLM.ensureContextWindow("gpt-6-luna");

    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("does not hold chats when LiteLLM reports no window at all", async () => {
    const startedAt = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(startedAt);
    mockModelInfo([deployment("custom-model", null)]);
    await LiteLLM.cacheContextWindows(true);

    global.fetch = jest.fn(() => new Promise(() => {}));
    clock.mockReturnValue(startedAt + 6 * 60_000);
    await LiteLLM.ensureContextWindow("custom-model");
    await settleBackgroundWork();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(LiteLLM.promptWindowLimit("custom-model")).toBe(4096);
  });

  it("keeps the pause of a new connection when an old lookup answers late", async () => {
    let answerOldLookup;
    global.fetch = jest.fn(
      () => new Promise((resolve) => (answerOldLookup = resolve))
    );
    const oldLookup = LiteLLM.cacheContextWindows(true);
    await settleBackgroundWork();

    process.env.LITE_LLM_API_KEY = `${process.env.LITE_LLM_API_KEY}-rotated`;
    mockModelInfoFailure(503);
    await LiteLLM.cacheContextWindows(true);
    answerOldLookup({
      ok: true,
      status: 200,
      json: async () => ({ data: [] }),
    });
    await oldLookup;

    await LiteLLM.ensureContextWindow("gpt-6-luna");
    await settleBackgroundWork();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps holding chats of a new connection while an old lookup fails late", async () => {
    let answerOldLookup;
    global.fetch = jest.fn(
      () => new Promise((resolve) => (answerOldLookup = resolve))
    );
    const oldLookup = LiteLLM.cacheContextWindows(true);
    await settleBackgroundWork();

    process.env.LITE_LLM_API_KEY = `${process.env.LITE_LLM_API_KEY}-rotated`;
    let answerNewLookup;
    global.fetch = jest.fn(
      () => new Promise((resolve) => (answerNewLookup = resolve))
    );
    let chatContinued = false;
    const chat = LiteLLM.ensureContextWindow("gpt-6-luna").then(
      () => (chatContinued = true)
    );
    answerOldLookup({ ok: false, status: 503, body: null });
    await oldLookup;
    await settleBackgroundWork();
    expect(chatContinued).toBe(false);

    answerNewLookup({
      ok: true,
      status: 200,
      json: async () => ({ data: [deployment("gpt-6-luna", 922000)] }),
    });
    await chat;
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("holds chats again after switching back to an earlier connection", async () => {
    const firstKey = process.env.LITE_LLM_API_KEY;
    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    await LiteLLM.cacheContextWindows(true);

    process.env.LITE_LLM_API_KEY = `${firstKey}-other`;
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(4096);
    process.env.LITE_LLM_API_KEY = firstKey;
    await LiteLLM.ensureContextWindow("gpt-6-luna");

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(LiteLLM.promptWindowLimit("gpt-6-luna")).toBe(922000);
  });

  it("sizes the chat limits from the reported window before compressing", async () => {
    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    const provider = new LiteLLM(null, "gpt-6-luna");
    await provider.assertModelContextLimits();

    expect(provider.promptWindowLimit()).toBe(922000);
    expect(provider.limits).toEqual({
      history: 922000 * 0.15,
      system: 922000 * 0.15,
      user: 922000 * 0.7,
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("gives agents the reported window for their tool output budgets", async () => {
    mockModelInfo([deployment("gpt-6-luna", 922000)]);
    await LiteLLM.cacheContextWindows(true);
    const Provider = require("../../../../utils/agents/aibitat/providers/ai-provider");

    expect(Provider.contextLimit("litellm", "gpt-6-luna")).toBe(922000);
  });
});
