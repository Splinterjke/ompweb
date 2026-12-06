import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { isMap, isScalar, isSeq, parseDocument, stringify, type Document } from "yaml";
import { getModelsConfigPath } from "./paths";
import { isRecord } from "../type-guards";
import { REDACTED_MODEL_CONFIG_VALUE } from "../models-config-drafts";

/**
 * Direct YAML access to omp's custom-models file (~/.omp/agent/models.yml).
 * Types and validation mirror the minimal subset of
 * oh-my-pi/packages/coding-agent/src/config/models-config(-schema).ts that the
 * web editor round-trips; unknown fields are preserved untouched.
 */

export const MODEL_API_OPTIONS = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-gemini-cli",
  "google-vertex",
] as const;

export const THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface ModelThinkingConfig {
  mode?: string;
  efforts?: string[];
  defaultLevel?: string;
  effortMap?: Record<string, string>;
  [key: string]: unknown;
}

export interface ModelDefinition {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  thinking?: ModelThinkingConfig;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  compat?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ProviderConfig {
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  auth?: "apiKey" | "none" | "oauth";
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models?: ModelDefinition[];
  modelOverrides?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ModelsFileConfig {
  providers?: Record<string, ProviderConfig>;
  [key: string]: unknown;
}


/** Mirrors validateProviderConfiguration(mode: "models-config") closely enough
 * to reject configs omp itself would refuse to load. Throws on failure. */
export function validateModelsConfig(config: ModelsFileConfig): void {
  if (!isRecord(config)) throw new Error("Config must be an object");
  config = sanitizeModelsConfig(config);
  const providers = config.providers ?? {};
  if (!isRecord(providers)) throw new Error('"providers" must be an object');
  for (const [providerName, provider] of Object.entries(providers)) {
    if (!isRecord(provider)) throw new Error(`Provider ${providerName}: must be an object`);
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (models.length > 0) {
      if (!provider.baseUrl) {
        throw new Error(`Provider ${providerName}: "baseUrl" is required when defining custom models.`);
      }
      if (!provider.apiKey && (provider.auth ?? "apiKey") !== "none") {
        throw new Error(`Provider ${providerName}: "apiKey" is required when defining custom models unless auth is "none".`);
      }
    }
    // A value that merely CONTAINS the masked placeholder is a corrupted
    // credential, not a key: the editor shows the placeholder as the field
    // value, so typing a replacement after it produces e.g. eight bullets
    // followed by sk-NEW, and persisting that would destroy the real key.
    // The placeholder itself never reaches validation — restore drops it
    // when there is nothing stored to restore.
    assertNoMaskedSentinel(provider.apiKey, `Provider ${providerName}: "apiKey"`);
    assertNoMaskedSentinel(provider.headers, `Provider ${providerName}: "headers"`);
    for (const model of models) {
      if (!isRecord(model) || typeof model.id !== "string" || !model.id) {
        throw new Error(`Provider ${providerName}: model missing "id"`);
      }
      if (!provider.api && !model.api) {
        throw new Error(`Provider ${providerName}, model ${model.id}: no "api" specified. Set at provider or model level.`);
      }
      assertNoMaskedSentinel(model.headers, `Provider ${providerName}, model ${model.id}: "headers"`);
      if (typeof model.contextWindow === "number" && model.contextWindow <= 0) {
        throw new Error(`Provider ${providerName}, model ${model.id}: invalid contextWindow`);
      }
      if (typeof model.maxTokens === "number" && model.maxTokens <= 0) {
        throw new Error(`Provider ${providerName}, model ${model.id}: invalid maxTokens`);
      }
      // omp's schema requires all four cost fields whenever cost is present
      // (partial costs make omp reject the whole file), so refuse to write one.
      if (isRecord(model.cost)) {
        for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
          const value = model.cost[key];
          if (typeof value !== "number" || !Number.isFinite(value)) {
            throw new Error(`Provider ${providerName}, model ${model.id}: cost.${key} is required (cost needs input, output, cacheRead, and cacheWrite)`);
          }
        }
      }
    }
  }
}

/** Thrown when models.yml exists but cannot be parsed. Overwriting such a file
 * would silently delete every provider the user hand-wrote, so writes refuse
 * unless the caller explicitly opts in. */
export class ModelsConfigParseError extends Error {
  readonly path: string;
  readonly detail: string;
  constructor(path: string, detail: string) {
    super(`${path} is not valid YAML: ${detail}`);
    this.name = "ModelsConfigParseError";
    this.path = path;
    this.detail = detail;
  }
}

export interface ModelsConfigFile {
  path: string;
  exists: boolean;
  /** Raw file text, kept so writes can merge into the original document. */
  source?: string;
  /** Empty when `parseError` is set — never write this back over the file. */
  config: ModelsFileConfig;
  parseError?: string;
}

/** Drop empty model rows produced by blank YAML sequence entries or an empty
 * `id`. Malformed non-empty rows are retained so validation can report them. */
function sanitizeModelsConfig(config: ModelsFileConfig): ModelsFileConfig {
  if (!isRecord(config.providers)) return config;
  const providers = Object.fromEntries(Object.entries(config.providers).map(([providerId, provider]) => {
    if (!isRecord(provider) || !Array.isArray(provider.models)) return [providerId, provider];
    const models = provider.models.filter((model) => (
      !isRecord(model) || typeof model.id !== "string" || model.id.trim().length > 0
    ));
    return [providerId, { ...provider, models }];
  }));
  return { ...config, providers };
}

/**
 * Placeholder GET /api/models-config returns in place of a real credential
 * value. The file API denies models.yml outright on the grounds that the
 * purpose-built route "redacts what it returns" — returning keys verbatim
 * defeated that denial, so the route must never emit a real credential. The
 * placeholder is never a valid credential: PUT restores the stored value
 * when it sees it, and drops it when there is nothing stored to restore, so
 * it can never be persisted to disk.
 */
export const MASKED_API_KEY = "••••••••";

/** Reject a credential value that contains the placeholder without being it. */
function assertNoMaskedSentinel(value: unknown, label: string): void {
  if (typeof value === "string" && value.includes(MASKED_API_KEY)) {
    throw new Error(`${label} contains the masked placeholder — clear the field and type the full value`);
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === "string" && entry.includes(MASKED_API_KEY)) {
        throw new Error(`${label}.${key} contains the masked placeholder — clear the field and type the full value`);
      }
    }
  }
}

/** Copy of a headers record with every value replaced by the placeholder. */
function maskHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!isRecord(headers)) return headers;
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => (
    [key, typeof value === "string" && value !== "" ? MASKED_API_KEY : value]
  )));
}

/** Copy of a config with every provider `apiKey` and every provider/model
 * header value replaced by the placeholder. Header values are credentials
 * by construction (Authorization, X-Api-Key, Cookie, ...), so masking the
 * apiKey alone still returned them in plaintext. */
export function maskModelsConfigApiKeys(config: ModelsFileConfig): ModelsFileConfig {
  if (!isRecord(config.providers)) return config;
  const providers = Object.fromEntries(Object.entries(config.providers).map(([providerId, provider]) => {
    if (!isRecord(provider)) return [providerId, provider];
    const masked: Record<string, unknown> = { ...provider };
    if (typeof provider.apiKey === "string" && provider.apiKey !== "") masked.apiKey = MASKED_API_KEY;
    if (isRecord(provider.headers)) masked.headers = maskHeaders(provider.headers as Record<string, string>);
    if (Array.isArray(provider.models)) {
      masked.models = provider.models.map((model) => (
        isRecord(model) && isRecord(model.headers)
          ? { ...model, headers: maskHeaders(model.headers as Record<string, string>) }
          : model
      ));
    }
    return [providerId, masked];
  }));
  return { ...config, providers };
}

/** Undo masking for one credential-bearing record (a provider or a model):
 * an exact placeholder echoes the stored value back, a genuinely new value
 * overwrites it, and a placeholder with no stored value is dropped
 * (validation then rejects providers that need a key rather than saving the
 * placeholder as one). */
function restoreMaskedRecord(
  record: Record<string, unknown>,
  stored: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record };
  if (record.apiKey === MASKED_API_KEY) {
    const storedKey = isRecord(stored) ? stored.apiKey : undefined;
    if (typeof storedKey === "string" && storedKey !== "") out.apiKey = storedKey;
    else delete out.apiKey;
  }
  if (isRecord(record.headers)) {
    const storedHeaders = isRecord(stored) && isRecord(stored.headers) ? stored.headers : {};
    const headers: Record<string, unknown> = { ...(record.headers as Record<string, unknown>) };
    for (const [key, value] of Object.entries(headers)) {
      if (value !== MASKED_API_KEY) continue;
      const storedValue = storedHeaders[key];
      if (typeof storedValue === "string" && storedValue !== "") headers[key] = storedValue;
      else delete headers[key];
    }
    out.headers = headers;
  }
  return out;
}

/**
 * Undo masking on a client-submitted config.
 *
 * A record is matched to its stored counterpart by id; when a submitted id
 * has no stored counterpart and exactly one stored record is absent from the
 * submission, that orphan is the match — that is a rename, which otherwise
 * loses the masked key (the editor keeps the provider object, mask included,
 * under the new name). Two or more orphans make the match ambiguous, so no
 * restore happens and validation fails safe instead of adopting a stranger's
 * key.
 */
export function restoreModelsConfigApiKeys(config: ModelsFileConfig, stored: ModelsFileConfig): ModelsFileConfig {
  if (!isRecord(config) || !isRecord(config.providers)) return config;
  const storedProviders = isRecord(stored?.providers) ? stored.providers : {};
  const submittedIds = new Set(Object.keys(config.providers));
  const orphanProviders = Object.entries(storedProviders)
    .filter(([id, provider]) => !submittedIds.has(id) && isRecord(provider));
  const providers = Object.fromEntries(Object.entries(config.providers).map(([providerId, provider]) => {
    if (!isRecord(provider)) return [providerId, provider];
    const storedProvider = isRecord(storedProviders[providerId])
      ? storedProviders[providerId]
      : orphanProviders.length === 1 ? orphanProviders[0][1] : undefined;
    let restored = restoreMaskedRecord(provider as Record<string, unknown>, storedProvider);
    if (Array.isArray(provider.models) && isRecord(storedProvider) && Array.isArray(storedProvider.models)) {
      const storedModels = storedProvider.models as unknown[];
      const submittedModelIds = new Set(
        (provider.models as unknown[]).map((m) => (isRecord(m) ? m.id : undefined)).filter((id): id is string => typeof id === "string"),
      );
      const orphanModels = storedModels.filter((m) => (
        isRecord(m) && typeof m.id === "string" && !submittedModelIds.has(m.id)
      ));
      restored = {
        ...restored,
        models: (provider.models as unknown[]).map((model) => {
          if (!isRecord(model)) return model;
          const storedModel = storedModels.find((m) => isRecord(m) && m.id === model.id)
            ?? (orphanModels.length === 1 ? orphanModels[0] : undefined);
          return restoreMaskedRecord(model as Record<string, unknown>, storedModel);
        }),
      };
    } else if (Array.isArray(provider.models)) {
      restored = {
        ...restored,
        models: (provider.models as unknown[]).map((model) => (
          isRecord(model) ? restoreMaskedRecord(model as Record<string, unknown>, undefined) : model
        )),
      };
    }
    return [providerId, restored];
  }));
  return { ...config, providers };
}

/** Read models.yml, reporting rather than swallowing parse failures. */
export function readModelsConfigFile(): ModelsConfigFile {
  const path = getModelsConfigPath();
  if (!existsSync(path)) return { path, exists: false, config: { providers: {} } };

  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    return { path, exists: true, config: { providers: {} }, parseError: String(error) };
  }

  // parseDocument collects syntax errors instead of throwing on the first one.
  const doc = parseDocument(source);
  if (doc.errors.length > 0) {
    return { path, exists: true, source, config: { providers: {} }, parseError: doc.errors[0].message };
  }
  const parsed = doc.toJS() as unknown;
  if (parsed === null || parsed === undefined) {
    return { path, exists: true, source, config: { providers: {} } };
  }
  if (!isRecord(parsed)) {
    return {
      path,
      exists: true,
      source,
      config: { providers: {} },
      parseError: "the top level of models.yml must be a mapping",
    };
  }
  return { path, exists: true, source, config: sanitizeModelsConfig(parsed as ModelsFileConfig) };
}

/** Tolerant read for consumers that only inspect the config (a broken file
 * reads as empty). Anything that writes the file back must go through
 * readModelsConfigFile()/writeModelsConfig() so a parse error blocks the write. */
export function readModelsConfig(): ModelsFileConfig {
  return readModelsConfigFile().config;
}

function redactConfiguredHeaders(value: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!value) return value;
  return Object.fromEntries(Object.entries(value).map(([name, headerValue]) => [
    name,
    headerValue.length > 0 ? REDACTED_MODEL_CONFIG_VALUE : headerValue,
  ]));
}

export function redactModelsConfig(config: ModelsFileConfig): ModelsFileConfig {
  if (!isRecord(config.providers)) return config;
  const providers = Object.fromEntries(Object.entries(config.providers).map(([name, provider]) => {
    const models = Array.isArray(provider.models)
      ? provider.models.map((model) => ({ ...model, headers: redactConfiguredHeaders(model.headers) }))
      : provider.models;
    return [name, {
      ...provider,
      ...(typeof provider.apiKey === "string" && provider.apiKey.length > 0
        ? { apiKey: REDACTED_MODEL_CONFIG_VALUE }
        : {}),
      headers: redactConfiguredHeaders(provider.headers),
      ...(Array.isArray(provider.models) ? { models } : {}),
    }];
  }));
  return { ...config, providers };
}

function restoreConfiguredHeaders(
  submitted: Record<string, string> | undefined,
  existing: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!submitted) return submitted;
  return Object.fromEntries(Object.entries(submitted).map(([name, value]) => [
    name,
    value === REDACTED_MODEL_CONFIG_VALUE ? existing?.[name] : value,
  ]).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function restoreRedactedModelsConfig(
  submitted: ModelsFileConfig,
  existing: ModelsFileConfig,
): ModelsFileConfig {
  if (!isRecord(submitted.providers)) return submitted;
  const existingProviders = existing.providers ?? {};
  const providers = Object.fromEntries(Object.entries(submitted.providers).map(([name, provider]) => {
    const existingProvider = existingProviders[name] ?? {};
    const existingModels = Array.isArray(existingProvider.models) ? existingProvider.models : [];
    const models = Array.isArray(provider.models)
      ? provider.models.map((model, index) => ({
          ...model,
          headers: restoreConfiguredHeaders(
            model.headers,
            existingModels.find((candidate) => candidate.id === model.id)?.headers ?? existingModels[index]?.headers,
          ),
        }))
      : provider.models;
    return [name, {
      ...provider,
      ...(provider.apiKey === REDACTED_MODEL_CONFIG_VALUE ? { apiKey: existingProvider.apiKey } : {}),
      headers: restoreConfiguredHeaders(provider.headers, existingProvider.headers),
      ...(Array.isArray(provider.models) ? { models } : {}),
    }];
  }));
  return { ...submitted, providers };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Comments live on the node they follow/precede, so a replaced node has to
 * inherit them or the user's annotations drift onto the wrong key. */
function carryComments(from: unknown, to: unknown): void {
  if (!from || !to || typeof from !== "object" || typeof to !== "object") return;
  const src = from as { comment?: string | null; commentBefore?: string | null; spaceBefore?: boolean };
  const dst = to as { comment?: string | null; commentBefore?: string | null; spaceBefore?: boolean };
  if (src.comment != null) dst.comment = src.comment;
  if (src.commentBefore != null) dst.commentBefore = src.commentBefore;
  if (src.spaceBefore) dst.spaceBefore = src.spaceBefore;
}

function scalarKey(key: unknown): string | undefined {
  if (isScalar(key) && (typeof key.value === "string" || typeof key.value === "number")) {
    return String(key.value);
  }
  return typeof key === "string" ? key : undefined;
}

function itemId(item: unknown): string | undefined {
  if (!isMap(item)) return undefined;
  const value = item.get("id");
  return typeof value === "string" ? value : undefined;
}

/** Rewrite `node` so it represents `value`, reusing the existing AST wherever
 * old and new agree — that reuse is what preserves comments and layout. */
function mergeNode(doc: Document, node: unknown, value: unknown): unknown {
  if (isMap(node) && isPlainRecord(value)) {
    const wanted = new Map(Object.entries(value).filter(([, v]) => v !== undefined));
    // Keys with non-scalar (complex) keys are left alone rather than dropped.
    node.items = node.items.filter((pair) => {
      const key = scalarKey(pair.key);
      return key === undefined || wanted.has(key);
    });
    for (const [key, v] of wanted) {
      const pair = node.items.find((p) => scalarKey(p.key) === key);
      if (pair) pair.value = mergeNode(doc, pair.value, v);
      else node.set(doc.createNode(key), doc.createNode(v));
    }
    return node;
  }

  if (isSeq(node) && Array.isArray(value)) {
    const previous = [...node.items];
    // Match by `id` first: the editor reorders/removes models, and positional
    // matching would move a model's comments onto its neighbour.
    const byId = new Map<string, unknown>();
    for (const item of previous) {
      const id = itemId(item);
      if (id !== undefined && !byId.has(id)) byId.set(id, item);
    }
    node.items = value.map((entry, index) => {
      const id = isPlainRecord(entry) && typeof entry.id === "string" ? entry.id : undefined;
      let old: unknown;
      if (id !== undefined) {
        old = byId.get(id);
        if (old !== undefined) byId.delete(id);
      } else {
        old = previous[index];
      }
      return mergeNode(doc, old, entry);
    }) as typeof node.items;
    return node;
  }

  if (isScalar(node) && !isPlainRecord(value) && !Array.isArray(value)) {
    // Keep the original scalar (and its quoting style) only for same-typed
    // values — reusing a quoted string node for a number would re-quote it.
    if (typeof node.value === typeof value) {
      node.value = value;
      return node;
    }
  }

  const created = doc.createNode(value);
  carryComments(node, created);
  return created;
}

/** Serialize a config. When `existingSource` is a parseable document the edit
 * is applied onto it so hand-written comments and formatting survive. */
export function serializeModelsConfig(config: ModelsFileConfig, existingSource?: string): string {
  if (existingSource === undefined || existingSource.trim() === "") return stringify(config);
  const doc = parseDocument(existingSource);
  if (doc.errors.length > 0) return stringify(config);
  if (!isMap(doc.contents)) {
    // Comment-only or non-mapping document: replacing contents still keeps the
    // file's leading comments (they hang off the document, not the node).
    doc.contents = doc.createNode(config) as unknown as typeof doc.contents;
    return doc.toString();
  }
  mergeNode(doc, doc.contents, config);
  return doc.toString();
}

export interface WriteModelsConfigOptions {
  /** Replace an unparseable models.yml instead of refusing — destroys whatever
   * the user has in the file, so only pass it on an explicit user request. */
  overwriteUnparseable?: boolean;
}

export function writeModelsConfig(config: ModelsFileConfig, options: WriteModelsConfigOptions = {}): void {
  const current = readModelsConfigFile();
  if (current.parseError && !options.overwriteUnparseable) {
    throw new ModelsConfigParseError(current.path, current.parseError);
  }
  const text = serializeModelsConfig(sanitizeModelsConfig(config), current.parseError ? undefined : current.source);
  const dir = dirname(current.path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Write-then-rename: a crash mid-write must not leave models.yml truncated,
  // which would disable every custom model until the user repairs it by hand.
  const temp = join(dir, `.${basename(current.path)}.omp-web-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, current.path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
