import { createServer } from "node:http";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const dataDir = path.join(__dirname, "data");
const applicationsPath = path.join(dataDir, "applications.json");
const filtersPath = path.join(dataDir, "filters.json");
const exaContextPath = path.join(dataDir, "exa-context.json");
const notesPath = path.join(dataDir, "notes.json");
const credentialsPath = path.join(process.env.HOME ?? "", ".config", "credentials", ".env");
const promptCompilerModel = "anthropic/claude-opus-4.8-fast";
const fastClassifierModel = "google/gemini-3.1-flash-lite";
const qualityClassifierModel = "anthropic/claude-opus-4.8";
const openRouterUrl = "https://openrouter.ai/api/v1/chat/completions";
const filterBatchSize = 40;
const fastBatchConcurrency = 6;
const qualityBatchConcurrency = 1;

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

let applicationsCache = null;
let exaContextCache = null;
let filtersCache = null;
let notesCache = null;
let filtersClearedAt = 0;
const deletedFilterIds = new Set();
let writeQueue = Promise.resolve();

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function getApplications() {
  if (!applicationsCache) {
    applicationsCache = await readJson(applicationsPath, []);
  }
  return applicationsCache;
}

async function getNotes() {
  if (!notesCache) {
    notesCache = await readJson(notesPath, {});
  }
  return notesCache;
}

async function getFilters() {
  if (!filtersCache) {
    filtersCache = normalizeFilterStore(await readJson(filtersPath, { filters: [], mode: "and" }));
  }
  return filtersCache;
}

async function getExaContextCache() {
  if (!exaContextCache) {
    exaContextCache = await readJson(exaContextPath, {});
  }
  return exaContextCache;
}

async function writeJsonAtomic(filePath, data) {
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp`;
  writeQueue = writeQueue.then(async () => {
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, filePath);
  });
  await writeQueue;
}

async function writeNotes(notes) {
  await writeJsonAtomic(notesPath, notes);
}

async function writeFilters(filters) {
  filtersCache = normalizeFilterStore(filters);
  await writeJsonAtomic(filtersPath, filtersCache);
}

async function updateFilters(mutator) {
  writeQueue = writeQueue.then(async () => {
    const current = normalizeFilterStore(await readJson(filtersPath, filtersCache ?? { filters: [], mode: "and" }));
    const next = normalizeFilterStore(await mutator(current));
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    const tmpPath = `${filtersPath}.tmp`;
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, filtersPath);
    filtersCache = next;
  });
  await writeQueue;
  return filtersCache;
}

async function writeExaContext(cache) {
  exaContextCache = cache;
  await writeJsonAtomic(exaContextPath, cache);
}

function normalizeFilterResult(result) {
  const evidenceQuotes = Array.isArray(result?.evidenceQuotes)
    ? result.evidenceQuotes
    : Array.isArray(result?.evidence_quotes)
      ? result.evidence_quotes
      : [];

  return {
    matches: Boolean(result?.matches),
    confidence: Math.max(0, Math.min(100, Number.parseInt(result?.confidence ?? 0, 10) || 0)),
    evidenceQuotes: evidenceQuotes
      .map((quote) => String(quote ?? "").trim())
      .filter(Boolean)
      .slice(0, 4),
    rationale: String(result?.rationale ?? "").trim()
  };
}

function normalizeFilterLabel(value) {
  const words = String(value ?? "AI Filter")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, 2);

  return words.join(" ") || "AI Filter";
}

function normalizeStoredFilter(filter) {
  if (!filter || typeof filter !== "object") return null;
  const id = String(filter.id || Date.now());
  const results = {};
  const qualityStatusValues = new Set(["none", "pending", "running", "complete", "error"]);
  const qualityStatus = qualityStatusValues.has(filter.qualityStatus)
    ? filter.qualityStatus
    : filter.qualityComplete
      ? "complete"
      : "none";

  if (filter.results && typeof filter.results === "object") {
    for (const [applicationId, result] of Object.entries(filter.results)) {
      results[applicationId] = normalizeFilterResult(result);
    }
  }

  return {
    id,
    prompt: String(filter.prompt ?? ""),
    label: normalizeFilterLabel(filter.label ?? filter.prompt),
    classifierPrompt: String(filter.classifierPrompt ?? filter.classifier_prompt ?? "").trim(),
    positiveDefinition: String(filter.positiveDefinition ?? filter.positive_definition ?? "").trim(),
    promptModel: String(filter.promptModel ?? filter.model ?? promptCompilerModel),
    classifierModel: String(filter.classifierModel ?? fastClassifierModel),
    fastClassifierModel: String(filter.fastClassifierModel ?? fastClassifierModel),
    qualityClassifierModel: String(filter.qualityClassifierModel ?? qualityClassifierModel),
    qualityStatus,
    qualityProcessed: Math.max(0, Number.parseInt(filter.qualityProcessed ?? 0, 10) || 0),
    qualityTotal: Math.max(0, Number.parseInt(filter.qualityTotal ?? filter.total ?? 0, 10) || 0),
    qualityCompletedAt: filter.qualityCompletedAt ?? null,
    qualityError: filter.qualityError ? String(filter.qualityError) : null,
    usesExternalSearch: Boolean(filter.usesExternalSearch),
    createdAt: filter.createdAt ?? new Date().toISOString(),
    enabled: filter.enabled !== false,
    complete: filter.complete !== false,
    processed: Math.max(0, Number.parseInt(filter.processed ?? Object.keys(results).length, 10) || 0),
    total: Math.max(0, Number.parseInt(filter.total ?? 0, 10) || 0),
    error: filter.error ? String(filter.error) : null,
    results
  };
}

function normalizeFilterStore(raw) {
  const filters = Array.isArray(raw?.filters)
    ? raw.filters
    : raw?.active
      ? [raw.active]
      : [];

  return {
    mode: raw?.mode === "or" ? "or" : "and",
    filters: filters.map(normalizeStoredFilter).filter(Boolean)
  };
}

function activeFilterForCompatibility(store) {
  return store.filters.find((filter) => filter.enabled) ?? store.filters[0] ?? null;
}

function publicFilterStore(store) {
  return {
    ...store,
    active: activeFilterForCompatibility(store)
  };
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function sendText(response, status, text, contentType = "text/plain; charset=utf-8") {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store"
  });
  response.end(text);
}

function sendSse(response, event, data) {
  if (!response || response.destroyed || response.writableEnded) return false;
  try {
    response.write(`event: ${event}\n`);
    response.write(`data: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function parseBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        reject(new Error("Request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    request.on("error", reject);
  });
}

function csvCell(value) {
  const normalized = String(value ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return /[",\n]/.test(normalized) ? `"${normalized.replaceAll('"', '""')}"` : normalized;
}

function compactText(value, limit = 900) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function parseEnvText(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.replace(/^export\s+/, "").match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

async function getOpenRouterApiKey() {
  return getApiKeyFromEnv("OPENROUTER_API_KEY");
}

async function getExaApiKey() {
  return getApiKeyFromEnv("EXA_API_KEY");
}

async function getApiKeyFromEnv(name) {
  if (process.env[name]) return process.env[name];
  for (const filePath of [path.join(__dirname, ".env"), credentialsPath]) {
    try {
      const env = parseEnvText(await readFile(filePath, "utf8"));
      if (env[name]) return env[name];
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  return null;
}

function emptyReviewRecord() {
  return {
    note: "",
    favorite: false,
    discarded: false,
    updatedAt: null
  };
}

function normalizeReviewRecord(record) {
  return {
    ...emptyReviewRecord(),
    note: String(record?.note ?? ""),
    favorite: Boolean(record?.favorite),
    discarded: Boolean(record?.discarded),
    updatedAt: record?.updatedAt ?? null
  };
}

function hasReviewRecord(record) {
  return Boolean(record.note.trim() || record.favorite || record.discarded);
}

function mergedNotesCsv(applications, notes) {
  const columns = [
    "id",
    "submitted_at",
    "first_name",
    "last_name",
    "email",
    "location",
    "hub_track",
    "hub_travel",
    "favorite",
    "discarded",
    "note",
    "updated_at"
  ];
  const rows = [columns.join(",")];

  for (const application of applications) {
    const note = normalizeReviewRecord(notes[application.id]);
    rows.push(
      columns
        .map((column) => {
          if (column === "note") return csvCell(note.note ?? "");
          if (column === "favorite") return csvCell(note.favorite ? "TRUE" : "");
          if (column === "discarded") return csvCell(note.discarded ? "TRUE" : "");
          if (column === "updated_at") return csvCell(note.updatedAt ?? "");
          return csvCell(application[column] ?? "");
        })
        .join(",")
    );
  }

  return `${rows.join("\n")}\n`;
}

function applicationForPrompt(application) {
  const { email: _email, ...applicationWithoutEmail } = application;
  return {
    ...applicationWithoutEmail,
    ...externalContextForPrompt(application),
    id: application.id,
    name: [application.first_name, application.last_name].filter(Boolean).join(" "),
    full_name: [application.first_name, application.last_name].filter(Boolean).join(" "),
    location: application.location,
    linkedin: application.linkedin,
    track: application.hub_track,
    travel: application.hub_travel,
    current_work: application.career_es,
    reason_to_attend: application.reason_es,
    problem_to_work_on: application.hub_problem_es,
    access_needs: application.hub_access_es,
    additional_context: application.hub_extra_es
  };
}

function applicationSearchName(application) {
  return [application.first_name, application.last_name].filter(Boolean).join(" ").trim();
}

function linkedinUrl(application) {
  const url = String(application.linkedin ?? "").trim();
  return /^https?:\/\/(www\.)?linkedin\.com\//i.test(url) ? url : "";
}

function exaCacheKey(application) {
  return application.id;
}

function applicationForExaSearch(application) {
  const name = applicationSearchName(application);
  const linkedin = linkedinUrl(application);
  const parts = [
    name,
    application.career_es || application.career_en,
    application.location,
    linkedin
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : "";
}

async function postExa({ apiKey, endpoint, body }) {
  const response = await fetch(`https://api.exa.ai/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey
    },
    body: JSON.stringify(body)
  });

  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message = payload?.error ?? payload?.message ?? text ?? `HTTP ${response.status}`;
    const error = new Error(`Exa: ${message}`);
    error.status = response.status;
    throw error;
  }

  return payload ?? {};
}

function exaContextFromResults(results) {
  return results
    .slice(0, 2)
    .map((result) => ({
      title: compactText(result.title, 160),
      url: compactText(result.url, 260),
      snippet: compactText(
        [
          result.summary,
          ...(Array.isArray(result.highlights) ? result.highlights : []),
          result.text
        ]
          .filter(Boolean)
          .join(" "),
        1200
      )
    }))
    .filter((result) => result.title || result.url || result.snippet);
}

async function fetchExaContextForApplication(application, apiKey) {
  const directUrl = linkedinUrl(application);
  const query = applicationForExaSearch(application);
  if (!directUrl && !query) return null;

  if (directUrl) {
    try {
      const payload = await postExa({
        apiKey,
        endpoint: "contents",
        body: {
          ids: [directUrl],
          text: true,
          summary: true,
          highlights: {
            numSentences: 2
          }
        }
      });
      const directContext = exaContextFromResults(Array.isArray(payload.results) ? payload.results : []);
      if (directContext.length) {
        return {
          fetchedAt: new Date().toISOString(),
          results: directContext
        };
      }
    } catch {
      // Fall back to search; LinkedIn pages are not always retrievable directly.
    }
  }

  const searchBody = {
    query: directUrl || `${query} site:linkedin.com/in`,
    type: "fast",
    numResults: 2,
    includeDomains: ["linkedin.com"],
    contents: {
      highlights: {
        numSentences: 2
      },
      summary: true
    }
  };

  const payload = await postExa({ apiKey, endpoint: "search", body: searchBody });
  const context = exaContextFromResults(Array.isArray(payload.results) ? payload.results : []);
  return {
    fetchedAt: new Date().toISOString(),
    results: context
  };
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function enrichApplicationsWithExa(applications, response = null, shouldStop = () => false) {
  const apiKey = await getExaApiKey();
  if (!apiKey) return applications;

  const cache = await getExaContextCache();
  let dirty = false;
  let checked = 0;

  const enriched = await mapWithConcurrency(applications, 8, async (application) => {
    if (shouldStop()) return application;
    const key = exaCacheKey(application);
    const hasLinkedin = Boolean(linkedinUrl(application));
    if (hasLinkedin && !cache[key]) {
      try {
        cache[key] = await fetchExaContextForApplication(application, apiKey);
        dirty = true;
      } catch (error) {
        cache[key] = {
          fetchedAt: new Date().toISOString(),
          error: error.message,
          results: []
        };
        dirty = true;
      }
    }

    checked += 1;
    if (response && checked % 8 === 0) {
      sendSse(response, "status", { message: `Consultando LinkedIn ${checked}/${applications.length}` });
    }

    const context = cache[key]?.results;
    return context?.length
      ? {
          ...application,
          exa_linkedin_context: context
        }
      : application;
  });

  if (dirty) await writeExaContext(cache);
  return enriched;
}

function externalContextForPrompt(application) {
  const context = Array.isArray(application.exa_linkedin_context) ? application.exa_linkedin_context : [];
  return context.length
    ? {
        linkedin_contexto_exa: context
      }
    : {};
}

function promptCompilerSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      label: {
        type: "string",
        description: "Short English label, maximum 2 words, for the filter button."
      },
      classifier_prompt: {
        type: "string",
        description: "Operational criterion used for binary classification."
      },
      positive_definition: {
        type: "string",
        description: "Brief definition of when an application is inside the filter."
      },
      use_external_search: {
        type: "boolean",
        description:
          "True when external/LinkedIn context is useful; false when the local application fields are enough."
      }
    },
    required: ["label", "classifier_prompt", "positive_definition", "use_external_search"]
  };
}

function classifierSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            matches: { type: "boolean" },
            confidence: {
              type: "integer",
              description: "Confidence from 0 to 100."
            },
            evidence_quotes: {
              type: "array",
              items: { type: "string" },
              description:
                "Verbatim quotes copied from the application. Empty when matches is false."
            },
            rationale: {
              type: "string",
              description: "Brief reason, maximum one sentence."
            }
          },
          required: ["id", "matches", "confidence", "evidence_quotes", "rationale"]
        }
      }
    },
    required: ["results"]
  };
}

function extractAssistantText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        return part?.text ?? "";
      })
      .join("")
      .trim();
  }
  return "";
}

function parseJsonContent(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) throw new Error("The model returned an empty response.");

  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced) return JSON.parse(fenced[1]);

    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error("The model did not return valid JSON.");
  }
}

async function postOpenRouter({ apiKey, body }) {
  const response = await fetch(openRouterUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "http://localhost:3050",
      "X-Title": "Hackathon Application Reviewer"
    },
    body: JSON.stringify(body)
  });

  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message = payload?.error?.message ?? text ?? `HTTP ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  return payload;
}

async function callOpenRouterJson({ model, messages, schema, name, maxTokens }) {
  const apiKey = await getOpenRouterApiKey();
  if (!apiKey) {
    throw new Error("Missing OPENROUTER_API_KEY in environment, .env, or ~/.config/credentials/.env");
  }

  const responseFormats = [
    {
      type: "json_schema",
      json_schema: {
        name,
        strict: true,
        schema
      }
    },
    { type: "json_object" },
    null
  ];
  let lastError = null;

  for (const responseFormat of responseFormats) {
    try {
      const body = {
        model,
        messages,
        temperature: 0,
        max_tokens: maxTokens
      };
      if (responseFormat) body.response_format = responseFormat;
      const payload = await postOpenRouter({ apiKey, body });
      return parseJsonContent(extractAssistantText(payload));
    } catch (error) {
      lastError = error;
      if (error.status && error.status !== 400 && error.status !== 404) throw error;
    }
  }

  throw lastError ?? new Error("OpenRouter request failed.");
}

async function compileBinaryPrompt(userPrompt) {
  const json = await callOpenRouterJson({
    model: promptCompilerModel,
    name: "binary_filter_prompt",
    schema: promptCompilerSchema(),
    maxTokens: 2000,
    messages: [
      {
        role: "system",
        content: [
          "You are a prompt compiler for reviewing hackathon applications.",
          "Turn an open-ended user instruction, possibly dictated and detailed, into an operational binary filter that Gemini can apply later.",
          "Infer the user's real intention, expand short or colloquial phrasing, resolve reasonable ambiguity, and convert it into fast criteria.",
          "Return JSON only. The label must be in English and use at most 2 words.",
          "The classifier_prompt should be strict for concrete experience, skills, sectors, or interests, but allow reasonable inference when the filter requires it.",
          "Example: if the user asks for women, girls, female applicants, or another gender filter, say to infer mainly from name, pronouns, or personal text, accepting probable cases with lower confidence when uncertain.",
          "The classifier may also receive external Exa/LinkedIn context. Say that context can be used as secondary evidence for role, experience, organization, location, or professional identity.",
          "Set use_external_search=true only when external context could materially change classification: career trajectory, companies, seniority, public signals, research, projects, or validating the LinkedIn profile.",
          "Set use_external_search=false for filters that local fields solve well: probable gender by name/text, declared location, track, notes, application answers, availability, or preferences.",
          "Require verbatim evidence quotes from application fields when matches=true; for filters based on name or location, the exact name or location can be the quote."
        ].join(" ")
      },
      {
        role: "user",
        content: `Open user instruction:\n${userPrompt}`
      }
    ]
  });

  return {
    label: normalizeFilterLabel(json.label ?? userPrompt),
    classifierPrompt: String(json.classifier_prompt ?? userPrompt).trim(),
    positiveDefinition: String(json.positive_definition ?? "").trim(),
    useExternalSearch: Boolean(json.use_external_search),
    model: promptCompilerModel
  };
}

function buildClassificationMessages({ userPrompt, compiledPrompt, applications }) {
  return [
    {
      role: "system",
      content: [
        "You are a strict binary classifier for applications.",
        "Return only JSON matching the schema.",
        "Do not translate, correct, or paraphrase quotes.",
        "All rationales must be in English."
      ].join(" ")
    },
    {
      role: "user",
      content: `
Original user filter:
${userPrompt}

Operational prompt generated by the compiler:
${compiledPrompt.classifierPrompt}

Positive definition:
${compiledPrompt.positiveDefinition || compiledPrompt.classifierPrompt}

Classification rules:
- Return one result for each id, exactly once.
- matches=true when the application satisfies the filter intention according to the operational prompt.
- For concrete experience, skills, sectors, interests, or problems, require clear evidence in application fields.
- For filters that naturally require inference from available metadata, such as probable gender by name, country by location, language by text, or seniority by role, use reasonable inference instead of requiring an explicit phrase.
- If inference is possible but uncertain, you may use matches=true with lower confidence; use matches=false when evidence is insufficient or contradictory.
- For matches=true, include 1 to 3 evidence_quotes copied VERBATIM from the original application.
- Choose short but sufficient quotes, ideally 6 to 30 words. For name, location, track, or links, a short field quote is fine.
- For matches=false, evidence_quotes must be [].
- The email is unavailable. Use name, location, or LinkedIn only when the filter asks for it or they are necessary to infer the filter intent.
- Some records may include exa_linkedin_context with external search/LinkedIn snippets. You may use them as secondary evidence, and if you use them, copy the quote verbatim from those snippets.
- Keep rationale to one short sentence.

Applications:
${JSON.stringify(applications.map(applicationForPrompt))}
`
    }
  ];
}

async function classifyApplicationBatch({
  userPrompt,
  compiledPrompt,
  applications,
  model = fastClassifierModel,
  allowExternalSearch = true,
  response = null,
  shouldStop = () => false
}) {
  const enrichedApplications = allowExternalSearch && compiledPrompt.useExternalSearch
    ? await enrichApplicationsWithExa(applications, response, shouldStop)
    : applications;
  const json = await callOpenRouterJson({
    model,
    name: "binary_filter_results",
    schema: classifierSchema(),
    maxTokens: 12000,
    messages: buildClassificationMessages({ userPrompt, compiledPrompt, applications: enrichedApplications })
  });

  return Array.isArray(json.results) ? json.results : [];
}

function createFilterRecord({ userPrompt, compiledPrompt, total }) {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    prompt: userPrompt,
    label: compiledPrompt.label,
    classifierPrompt: compiledPrompt.classifierPrompt,
    positiveDefinition: compiledPrompt.positiveDefinition,
    promptModel: compiledPrompt.model,
    classifierModel: fastClassifierModel,
    fastClassifierModel,
    qualityClassifierModel,
    qualityStatus: "pending",
    qualityProcessed: 0,
    qualityTotal: total,
    qualityCompletedAt: null,
    qualityError: null,
    usesExternalSearch: Boolean(compiledPrompt.useExternalSearch),
    createdAt: new Date().toISOString(),
    enabled: true,
    complete: false,
    processed: 0,
    total,
    error: null,
    results: {}
  };
}

function normalizeRawClassificationResults(rawResults, allowedIds) {
  const applicationIds = new Set(allowedIds);
  const results = {};

  for (const result of Array.isArray(rawResults) ? rawResults : []) {
    if (!applicationIds.has(result.id)) continue;
    const normalized = normalizeFilterResult(result);
    results[result.id] = {
      ...normalized,
      evidenceQuotes: normalized.matches ? normalized.evidenceQuotes : []
    };
  }

  return results;
}

function applyResultsToFilter(filter, rawResults, applications) {
  const batchIds = applications.map((application) => application.id);
  const normalizedResults = normalizeRawClassificationResults(rawResults, batchIds);

  for (const id of batchIds) {
    filter.results[id] = normalizedResults[id] ?? {
      matches: false,
      confidence: 0,
      evidenceQuotes: [],
      rationale: "No classifier result."
    };
  }

  filter.processed = Object.keys(filter.results).length;
  return batchIds.map((id) => ({ id, result: filter.results[id] }));
}

function completeMissingFilterResults(filter, applications) {
  for (const application of applications) {
    if (!filter.results[application.id]) {
      filter.results[application.id] = {
        matches: false,
        confidence: 0,
        evidenceQuotes: [],
        rationale: "No classifier result."
      };
    }
  }
  filter.processed = Object.keys(filter.results).length;
  filter.total = applications.length;
  filter.complete = true;
}

function classificationBatches(applications) {
  const batches = [];
  for (let index = 0; index < applications.length; index += filterBatchSize) {
    batches.push({
      index: batches.length,
      applications: applications.slice(index, index + filterBatchSize)
    });
  }
  return batches;
}

async function classifyFilterBatches({
  filter,
  userPrompt,
  compiledPrompt,
  applications,
  model,
  concurrency,
  response,
  shouldStop,
  eventName,
  quality = false
}) {
  const batches = classificationBatches(applications);
  await mapWithConcurrency(batches, Math.max(1, Math.min(concurrency, batches.length)), async (batchInfo) => {
    if (shouldStop() || deletedFilterIds.has(filter.id)) return;
    const rawResults = await classifyApplicationBatch({
      userPrompt,
      compiledPrompt,
      applications: batchInfo.applications,
      model,
      allowExternalSearch: quality,
      response,
      shouldStop
    });
    if (shouldStop() || deletedFilterIds.has(filter.id)) return;

    const batchResults = applyResultsToFilter(filter, rawResults, batchInfo.applications);
    if (quality) {
      filter.qualityProcessed = Math.min(
        applications.length,
        (filter.qualityProcessed || 0) + batchInfo.applications.length
      );
      filter.qualityTotal = applications.length;
    }

    await saveFilterInStore(filter);
    if (response) {
      sendSse(response, eventName, {
        filterId: filter.id,
        processed: filter.processed,
        total: filter.total,
        qualityProcessed: filter.qualityProcessed || 0,
        qualityTotal: filter.qualityTotal || filter.total,
        batchIndex: batchInfo.index,
        batchResults,
        filter,
        store: publicFilterStore(await getFilters())
      });
    }
  });
}

async function runQualityRefinement({ filter, userPrompt, compiledPrompt, applications, response, shouldStop }) {
  if (shouldStop() || deletedFilterIds.has(filter.id)) return filter;

  filter.qualityStatus = "running";
  filter.qualityProcessed = 0;
  filter.qualityTotal = applications.length;
  filter.qualityError = null;
  await saveFilterInStore(filter);
  if (response) {
    sendSse(response, "quality_start", {
      filter,
      store: publicFilterStore(await getFilters())
    });
  }

  try {
    await classifyFilterBatches({
      filter,
      userPrompt,
      compiledPrompt,
      applications,
      model: qualityClassifierModel,
      concurrency: qualityBatchConcurrency,
      response,
      shouldStop,
      eventName: "quality_batch",
      quality: true
    });
    if (shouldStop() || deletedFilterIds.has(filter.id)) return filter;

    completeMissingFilterResults(filter, applications);
    filter.classifierModel = qualityClassifierModel;
    filter.qualityStatus = "complete";
    filter.qualityProcessed = applications.length;
    filter.qualityTotal = applications.length;
    filter.qualityCompletedAt = new Date().toISOString();
    filter.qualityError = null;
    await saveFilterInStore(filter);
    if (response) {
      sendSse(response, "quality_done", {
        filter,
        store: publicFilterStore(await getFilters())
      });
    }
  } catch (error) {
    filter.qualityStatus = "error";
    filter.qualityError = error.message;
    await saveFilterInStore(filter);
    if (response) {
      sendSse(response, "quality_error", {
        error: error.message,
        filter,
        store: publicFilterStore(await getFilters())
      });
    }
  }

  return filter;
}

async function saveFilterInStore(filter) {
  if (deletedFilterIds.has(filter.id)) return getFilters();
  return updateFilters((store) => {
    if (deletedFilterIds.has(filter.id)) return store;
    const nextFilters = store.filters.filter((item) => item.id !== filter.id);
    nextFilters.push(filter);
    return { ...store, filters: nextFilters };
  });
}

async function classifyAndStoreFilter({ userPrompt, response = null, shouldStop = () => false }) {
  const launchedAt = Date.now();
  const applications = await getApplications();
  let compiledPrompt;
  try {
    compiledPrompt = await compileBinaryPrompt(userPrompt);
  } catch (error) {
    if (response) sendSse(response, "error", { error: error.message });
    throw error;
  }
  if (launchedAt < filtersClearedAt) return null;
  if (shouldStop()) return null;
  const filter = createFilterRecord({ userPrompt, compiledPrompt, total: applications.length });
  await saveFilterInStore(filter);
  if (response) sendSse(response, "filter", { filter, store: publicFilterStore(await getFilters()) });

  try {
    await classifyFilterBatches({
      filter,
      userPrompt,
      compiledPrompt,
      applications,
      model: fastClassifierModel,
      concurrency: fastBatchConcurrency,
      response,
      shouldStop,
      eventName: "batch"
    });
    if (shouldStop()) return filter;

    completeMissingFilterResults(filter, applications);
    filter.classifierModel = fastClassifierModel;
    await saveFilterInStore(filter);
    if (response) sendSse(response, "done", { filter, store: publicFilterStore(await getFilters()) });
    void runQualityRefinement({
      filter,
      userPrompt,
      compiledPrompt,
      applications,
      response: null,
      shouldStop: () => false
    }).catch((error) => {
      console.error("Background quality refinement failed:", error);
    });
    return filter;
  } catch (error) {
    filter.error = error.message;
    filter.complete = false;
    filter.qualityStatus = "error";
    filter.qualityError = "The fast first pass did not complete.";
    await saveFilterInStore(filter);
    if (response) sendSse(response, "error", { error: error.message, filter });
    throw error;
  }
}

async function handleApi(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/applications") {
    const applications = await getApplications();
    const filters = publicFilterStore(await getFilters());
    const notes = await getNotes();
    sendJson(response, 200, {
      applications,
      filter: filters.active ?? null,
      filters,
      notes,
      source: {
        spreadsheetId: "sample",
        gid: "sample"
      }
    });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/filters") {
    const filters = publicFilterStore(await getFilters());
    sendJson(response, 200, filters);
    return true;
  }

  if (request.method === "DELETE" && url.pathname === "/api/filters") {
    const existing = await getFilters();
    for (const filter of existing.filters) deletedFilterIds.add(filter.id);
    filtersClearedAt = Date.now();
    await updateFilters((store) => ({ ...store, filters: [] }));
    sendJson(response, 200, { ok: true, ...publicFilterStore(await getFilters()) });
    return true;
  }

  if (request.method === "PATCH" && url.pathname === "/api/filters/mode") {
    const body = await parseBody(request);
    await updateFilters((store) => ({ ...store, mode: body.mode === "or" ? "or" : "and" }));
    sendJson(response, 200, { ok: true, ...publicFilterStore(await getFilters()) });
    return true;
  }

  const filterMatch = url.pathname.match(/^\/api\/filters\/([^/]+)$/);
  if (filterMatch && request.method === "PATCH") {
    const filterId = decodeURIComponent(filterMatch[1]);
    const body = await parseBody(request);
    await updateFilters((store) => ({
      ...store,
      filters: store.filters.map((filter) => {
        if (filter.id !== filterId) return filter;
        return {
          ...filter,
          enabled: Object.hasOwn(body, "enabled") ? Boolean(body.enabled) : filter.enabled
        };
      })
    }));
    sendJson(response, 200, { ok: true, ...publicFilterStore(await getFilters()) });
    return true;
  }

  if (filterMatch && request.method === "DELETE") {
    const filterId = decodeURIComponent(filterMatch[1]);
    deletedFilterIds.add(filterId);
    await updateFilters((store) => ({
      ...store,
      filters: store.filters.filter((filter) => filter.id !== filterId)
    }));
    sendJson(response, 200, { ok: true, ...publicFilterStore(await getFilters()) });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/filters/stream") {
    const body = await parseBody(request);
    const userPrompt = String(body.prompt ?? "").trim();
    if (!userPrompt) {
      sendJson(response, 400, { error: "Prompt is required" });
      return true;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive"
    });
    response.flushHeaders?.();
    sendSse(response, "status", { message: "Compilando filtro" });
    try {
      await classifyAndStoreFilter({
        userPrompt,
        response,
        shouldStop: () => false
      });
    } catch {
      // The error event has already been sent to the stream.
    } finally {
      if (!response.destroyed && !response.writableEnded) response.end();
    }
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/filters") {
    const body = await parseBody(request);
    const userPrompt = String(body.prompt ?? "").trim();
    if (!userPrompt) {
      sendJson(response, 400, { error: "Prompt is required" });
      return true;
    }

    const filter = await classifyAndStoreFilter({ userPrompt });
    sendJson(response, 200, {
      ok: true,
      active: filter,
      filter,
      filters: publicFilterStore(await getFilters())
    });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/export/notes.csv") {
    const applications = await getApplications();
    const notes = await getNotes();
    sendText(response, 200, mergedNotesCsv(applications, notes), "text/csv; charset=utf-8");
    return true;
  }

  const noteMatch = url.pathname.match(/^\/api\/notes\/([^/]+)$/);
  if (request.method === "PUT" && noteMatch) {
    const id = decodeURIComponent(noteMatch[1]);
    const applications = await getApplications();
    if (!applications.some((application) => application.id === id)) {
      sendJson(response, 404, { error: "Application not found" });
      return true;
    }

    const body = await parseBody(request);
    const notes = await getNotes();

    const record = normalizeReviewRecord(notes[id]);
    if (Object.hasOwn(body, "note")) record.note = String(body.note ?? "");
    if (Object.hasOwn(body, "favorite")) record.favorite = Boolean(body.favorite);
    if (Object.hasOwn(body, "discarded")) record.discarded = Boolean(body.discarded);
    if (record.favorite) record.discarded = false;
    if (record.discarded) record.favorite = false;

    if (hasReviewRecord(record)) {
      record.updatedAt = new Date().toISOString();
      notes[id] = record;
    } else {
      delete notes[id];
    }
    await writeNotes(notes);
    sendJson(response, 200, { ok: true, record: notes[id] ?? emptyReviewRecord() });
    return true;
  }

  return false;
}

async function serveStatic(request, response, url) {
  const pathname = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const filePath = path.normalize(path.join(publicDir, pathname));

  if (!filePath.startsWith(publicDir)) {
    sendText(response, 403, "Forbidden");
    return;
  }

  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) {
      sendText(response, 404, "Not found");
      return;
    }

    response.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": "no-store"
    });
    createReadStream(filePath).pipe(response);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendText(response, 404, "Not found");
      return;
    }
    throw error;
  }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      const handled = await handleApi(request, response, url);
      if (!handled) sendJson(response, 404, { error: "Not found" });
      return;
    }
    await serveStatic(request, response, url);
  } catch (error) {
    console.error(error);
    sendJson(response, 500, { error: error.message });
  }
});

const basePort = Number.parseInt(process.env.PORT ?? "3050", 10);

function listen(port) {
  server.once("error", (error) => {
    if (error.code === "EADDRINUSE" && port < basePort + 20) {
      listen(port + 1);
      return;
    }
    throw error;
  });
  server.listen(port, () => {
    console.log(`Review app running at http://localhost:${port}`);
    console.log("Notes are saved to data/notes.json");
  });
}

listen(basePort);
