const { NativeEmbedder } = require("../../EmbeddingEngines/native");
const {
  LLMPerformanceMonitor,
} = require("../../helpers/chat/LLMPerformanceMonitor");
const {
  handleDefaultStreamResponseV2,
  formatChatHistory,
} = require("../../helpers/chat/responses");
const {
  temperatureParam,
} = require("../../agents/aibitat/providers/helpers/tooled");
const { ContextWindowCache } = require("../../helpers/contextWindowCache");

const DEFAULT_CONTEXT_WINDOW = 4096;
// Bounds how long a hung proxy holds the boot and the first chats of a connection.
const MODEL_INFO_TIMEOUT_MS = 5_000;
// After a failed lookup, chats keep the cached or configured window until the retry.
const RETRY_AFTER_FAILURE_MS = 30_000;

class LiteLLM {
  constructor(embedder = null, modelPreference = null) {
    const { OpenAI: OpenAIApi } = require("openai");
    if (!process.env.LITE_LLM_BASE_PATH)
      throw new Error(
        "LiteLLM must have a valid base path to use for the api."
      );

    this.className = "LiteLLM";
    this.basePath = process.env.LITE_LLM_BASE_PATH;
    this.openai = new OpenAIApi({
      baseURL: this.basePath,
      apiKey: process.env.LITE_LLM_API_KEY ?? null,
    });
    this.model = modelPreference ?? process.env.LITE_LLM_MODEL_PREF ?? null;

    if (!this.model) throw new Error("LiteLLM must have a valid model set.");
    // Limits are resolved in assertModelContextLimits; start the lookup now.
    this.limits = null;
    LiteLLM.ensureContextWindow(this.model);

    this.embedder = embedder ?? new NativeEmbedder();
    this.log(`Inference API: ${this.basePath} Model: ${this.model}`);
  }

  log(text, ...args) {
    LiteLLM.#slog(text, ...args);
  }

  static #slog(text, ...args) {
    console.log(`\x1b[36m[LiteLLM]\x1b[0m ${text}`, ...args);
  }

  async assertModelContextLimits() {
    if (this.limits !== null) return;
    await LiteLLM.ensureContextWindow(this.model);
    const contextWindow = this.promptWindowLimit();
    this.limits = {
      history: contextWindow * 0.15,
      system: contextWindow * 0.15,
      user: contextWindow * 0.7,
    };
    this.log(
      `${this.model} is using a max context window of ${contextWindow} tokens.`
    );
  }

  /** The last failed /model/info lookup of a connection; see ensureContextWindow. */
  static #lookupFailure = { connection: null, failedAt: 0 };

  static #connection() {
    return `${process.env.LITE_LLM_BASE_PATH}|${process.env.LITE_LLM_API_KEY ?? ""}`;
  }

  /** A changed base path or key starts without a failure, like the cache does. */
  static #currentLookupFailure() {
    const connection = LiteLLM.#connection();
    if (LiteLLM.#lookupFailure.connection !== connection)
      LiteLLM.#lookupFailure = { connection, failedAt: 0 };
    return LiteLLM.#lookupFailure;
  }

  static #contextWindows = new ContextWindowCache({
    connection: () => LiteLLM.#connection(),
    fetchAll: () => LiteLLM.#fetchContextWindows(),
    log: (...args) => LiteLLM.#slog(...args),
  });

  /**
   * Refresh the context windows of every model the key may use.
   * @param {boolean} force - Refresh even if the cached inventory has not expired.
   * @returns {Promise<void>}
   */
  static async cacheContextWindows(force = false) {
    await LiteLLM.#contextWindows.refresh({ force });
  }

  /**
   * Keep the model's window current for chats and agent steps. Until the windows
   * of the connection have loaded once, they wait for /model/info, at most
   * MODEL_INFO_TIMEOUT_MS. Later refreshes run in the background while chats keep
   * the known window, so a changed window applies from the next chat on, and a
   * model added to LiteLLM gets the configured or default window until the next
   * refresh, at most five minutes. For RETRY_AFTER_FAILURE_MS after a failed lookup
   * no request is made, so an unreachable proxy costs neither time nor log lines.
   * @param {string} model
   * @returns {Promise<void>} Never rejects.
   */
  static async ensureContextWindow(model) {
    const sinceFailure = Date.now() - LiteLLM.#currentLookupFailure().failedAt;
    // A clock set back after a failure must not stretch the pause.
    if (sinceFailure >= 0 && sinceFailure < RETRY_AFTER_FAILURE_MS) return;
    const lookup = LiteLLM.#contextWindows.ensure(model);
    if (!LiteLLM.#contextWindows.inventoryLoaded) await lookup;
  }

  /**
   * LiteLLM lists the configured model_info of every model the key may use; the
   * proxy serves /model/info with and without the /v1 prefix of the base path.
   * A failure is recorded for the connection the lookup started with, so a late
   * answer after a settings change cannot touch the new connection, and rethrown,
   * so the cache keeps the windows it has.
   * @returns {Promise<Record<string, number>>} Context window by model name.
   */
  static async #fetchContextWindows() {
    const failure = LiteLLM.#currentLookupFailure();
    try {
      return await LiteLLM.#requestContextWindows();
    } catch (error) {
      failure.failedAt = Date.now();
      throw error;
    }
  }

  static async #requestContextWindows() {
    const apiKey = process.env.LITE_LLM_API_KEY;
    const basePath = process.env.LITE_LLM_BASE_PATH.replace(/\/+$/, "");
    const response = await fetch(`${basePath}/model/info`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(MODEL_INFO_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`LiteLLM:/model/info ${response.status}`);
    }
    const body = await response.json();
    // A proxy without models may answer data: null; any other non-list is an error.
    const deployments = body?.data === null ? [] : body?.data;
    if (!Array.isArray(deployments))
      throw new Error("LiteLLM:/model/info answered without a model list");
    // No prototype, so model names such as "constructor" stay plain keys.
    const windows = Object.create(null);
    for (const deployment of deployments) {
      const modelName = deployment?.model_name;
      const window = Number(deployment?.model_info?.max_input_tokens);
      if (!modelName || !Number.isInteger(window) || window <= 0) continue;
      // One model name can have several deployments; the smallest reported window
      // fits all of them. Deployments without a window are skipped.
      windows[modelName] = Math.min(windows[modelName] ?? window, window);
    }
    return windows;
  }

  #appendContext(contextTexts = []) {
    if (!contextTexts || !contextTexts.length) return "";
    return (
      "\nContext:\n" +
      contextTexts
        .map((text, i) => {
          return `[CONTEXT ${i}]:\n${text}\n[END CONTEXT ${i}]\n\n`;
        })
        .join("")
    );
  }

  streamingEnabled() {
    return "streamGetChatCompletion" in this;
  }

  /**
   * The window LiteLLM reports for the model. LITE_LLM_MODEL_TOKEN_LIMIT can only
   * lower it, and applies alone when LiteLLM reports none; 4096 when neither is known.
   * @param {string} modelName
   * @returns {number}
   */
  static promptWindowLimit(modelName) {
    const reported = LiteLLM.#contextWindows.get(modelName);
    const configured = Number(process.env.LITE_LLM_MODEL_TOKEN_LIMIT);
    if (!(configured > 0)) return reported ?? DEFAULT_CONTEXT_WINDOW;
    return reported ? Math.min(configured, reported) : configured;
  }

  promptWindowLimit() {
    return this.constructor.promptWindowLimit(this.model);
  }

  // Short circuit since we have no idea if the model is valid or not
  // in pre-flight for generic endpoints
  isValidChatCompletionModel(_modelName = "") {
    return true;
  }

  /**
   * Generates appropriate content array for a message + attachments.
   * @param {{userPrompt:string, attachments: import("../../helpers").Attachment[]}}
   * @returns {string|object[]}
   */
  #generateContent({ userPrompt, attachments = [] }) {
    if (!attachments.length) {
      return userPrompt;
    }

    const content = [{ type: "text", text: userPrompt }];
    for (let attachment of attachments) {
      content.push({
        type: "image_url",
        image_url: {
          url: attachment.contentString,
        },
      });
    }
    return content.flat();
  }

  /**
   * Construct the user prompt for this model.
   * @param {{attachments: import("../../helpers").Attachment[]}} param0
   * @returns
   */
  constructPrompt({
    systemPrompt = "",
    contextTexts = [],
    chatHistory = [],
    userPrompt = "",
    attachments = [],
  }) {
    const prompt = {
      role: "system",
      content: `${systemPrompt}${this.#appendContext(contextTexts)}`,
    };
    return [
      prompt,
      ...formatChatHistory(chatHistory, this.#generateContent),
      {
        role: "user",
        content: this.#generateContent({ userPrompt, attachments }),
      },
    ];
  }

  async getChatCompletion(
    messages = null,
    { temperature = this.temperature } = {}
  ) {
    const result = await LLMPerformanceMonitor.measureAsyncFunction(
      this.openai.chat.completions
        .create({
          model: this.model,
          messages,
          ...temperatureParam(temperature),
        })
        .catch((e) => {
          throw new Error(e.message);
        })
    );

    if (
      !result.output.hasOwnProperty("choices") ||
      result.output.choices.length === 0
    )
      return null;

    return {
      textResponse: result.output.choices[0].message.content,
      metrics: {
        prompt_tokens: result.output.usage?.prompt_tokens || 0,
        completion_tokens: result.output.usage?.completion_tokens || 0,
        total_tokens: result.output.usage?.total_tokens || 0,
        outputTps:
          (result.output.usage?.completion_tokens || 0) / result.duration,
        duration: result.duration,
        model: this.model,
        provider: this.className,
        timestamp: new Date(),
      },
    };
  }

  async streamGetChatCompletion(
    messages = null,
    { temperature = this.temperature } = {}
  ) {
    const measuredStreamRequest = await LLMPerformanceMonitor.measureStream({
      func: this.openai.chat.completions.create({
        model: this.model,
        stream: true,
        messages,
        ...temperatureParam(temperature),
      }),
      messages,
      runPromptTokenCalculation: true,
      modelTag: this.model,
      provider: this.className,
    });

    return measuredStreamRequest;
  }

  handleStream(response, stream, responseProps) {
    return handleDefaultStreamResponseV2(response, stream, responseProps);
  }

  // Simple wrapper for dynamic embedder & normalize interface for all LLM implementations
  async embedTextInput(textInput) {
    return await this.embedder.embedTextInput(textInput);
  }
  async embedChunks(textChunks = []) {
    return await this.embedder.embedChunks(textChunks);
  }

  async compressMessages(promptArgs = {}, rawHistory = []) {
    await this.assertModelContextLimits();
    const { messageArrayCompressor } = require("../../helpers/chat");
    const messageArray = this.constructPrompt(promptArgs);
    return await messageArrayCompressor(this, messageArray, rawHistory);
  }
}

module.exports = {
  LiteLLM,
};
