const state = {
  filters: {
    mode: "and",
    filters: []
  },
  soloFilterId: null,
  localFilters: {
    favorites: false,
    discarded: false
  },
  filterJobs: {},
  applications: [],
  filteredIds: [],
  notes: {},
  currentId: null,
  search: ""
};

const elements = {
  aiFilterForm: document.querySelector("#aiFilterForm"),
  aiFilterStatus: document.querySelector("#aiFilterStatus"),
  aiPromptInput: document.querySelector("#aiPromptInput"),
  appList: document.querySelector("#appList"),
  applicantName: document.querySelector("#applicantName"),
  andModeButton: document.querySelector("#andModeButton"),
  contactLine: document.querySelector("#contactLine"),
  filterEvidence: document.querySelector("#filterEvidence"),
  filterChipRow: document.querySelector("#filterChipRow"),
  filterLoading: document.querySelector("#filterLoading"),
  filterLoadingDetail: document.querySelector("#filterLoadingDetail"),
  filterLoadingTitle: document.querySelector("#filterLoadingTitle"),
  filterPromptPopover: document.querySelector("#filterPromptPopover"),
  fieldStack: document.querySelector("#fieldStack"),
  filteredCount: document.querySelector("#filteredCount"),
  nextButton: document.querySelector("#nextButton"),
  orModeButton: document.querySelector("#orModeButton"),
  notesInput: document.querySelector("#notesInput"),
  previousButton: document.querySelector("#previousButton"),
  progressCounter: document.querySelector("#progressCounter"),
  runFilterButton: document.querySelector("#runFilterButton"),
  saveState: document.querySelector("#saveState"),
  searchInput: document.querySelector("#searchInput"),
  submittedAt: document.querySelector("#submittedAt"),
  tagRow: document.querySelector("#tagRow")
};

const fieldGroups = [
  {
    label: "Current Work",
    key: "career_es"
  },
  {
    label: "Why They Want To Attend",
    key: "reason_es"
  },
  {
    label: "Problem To Work On",
    key: "hub_problem_es"
  },
  {
    label: "Access Needs",
    key: "hub_access_es"
  },
  {
    label: "Additional Context",
    key: "hub_extra_es"
  }
];

let saveTimer = null;
let saveController = null;
let promptPopoverTimer = null;
let filterPollingTimer = null;
let lastFilterLaunch = {
  prompt: "",
  at: 0
};

function fullName(application) {
  return [application.first_name, application.last_name].filter(Boolean).join(" ").trim() || "Unnamed applicant";
}

function normalize(value) {
  return String(value || "").toLowerCase();
}

function noteFor(id) {
  return state.notes[id]?.note || "";
}

function reviewFor(id) {
  return state.notes[id] || {};
}

function aiFilters() {
  return Array.isArray(state.filters.filters) ? state.filters.filters : [];
}

function enabledAiFilters() {
  return aiFilters().filter((filter) => filter.enabled !== false);
}

function isFilterWorking(filter) {
  return Boolean(filter && !filter.error && !filter.complete);
}

function needsFilterPolling() {
  return aiFilters().some(
    (filter) => filter.complete && (filter.qualityStatus === "pending" || filter.qualityStatus === "running")
  );
}

function scheduleFilterPolling() {
  window.clearTimeout(filterPollingTimer);
  if (!needsFilterPolling()) return;
  filterPollingTimer = window.setTimeout(refreshFilters, 12000);
}

async function refreshFilters() {
  try {
    const response = await fetch("/api/filters");
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Could not refresh filters.");
    applyFilterStore(payload);
  } catch {
    scheduleFilterPolling();
  }
}

function activeSoloFilter() {
  const filter = aiFilters().find((item) => item.id === state.soloFilterId);
  return filter?.enabled !== false && isFilterWorking(filter) ? filter : null;
}

function isAiMatch(id) {
  return enabledAiFilters().some((filter) => filter.results?.[id]?.matches);
}

function aiMatchCount(filter) {
  return Object.values(filter.results || {}).filter((result) => result.matches).length;
}

function activeFilterConditions() {
  const soloFilter = activeSoloFilter();
  if (soloFilter) {
    return [
      {
        id: soloFilter.id,
        label: soloFilter.label,
        solo: true,
        matches: (application) => Boolean(soloFilter.results?.[application.id]?.matches)
      }
    ];
  }

  const conditions = [];
  if (state.localFilters.favorites) {
    conditions.push({
      id: "favorites",
      label: "Favorites",
      matches: (application) => isFavorite(application.id)
    });
  }
  if (state.localFilters.discarded) {
    conditions.push({
      id: "discarded",
      label: "Discarded",
      matches: (application) => isDiscarded(application.id)
    });
  }
  for (const filter of enabledAiFilters()) {
    conditions.push({
      id: filter.id,
      label: filter.label,
      matches: (application) => Boolean(filter.results?.[application.id]?.matches)
    });
  }
  return conditions;
}

function isFavorite(id) {
  return Boolean(reviewFor(id).favorite);
}

function isDiscarded(id) {
  return Boolean(reviewFor(id).discarded);
}

function hasReviewRecord(record) {
  return Boolean(String(record.note || "").trim() || record.favorite || record.discarded);
}

function setLocalReview(id, patch) {
  const next = {
    note: noteFor(id),
    favorite: isFavorite(id),
    discarded: isDiscarded(id),
    updatedAt: reviewFor(id).updatedAt || null,
    ...patch
  };

  if (hasReviewRecord(next)) {
    state.notes[id] = next;
    return next;
  }

  delete state.notes[id];
  return { note: "", favorite: false, discarded: false, updatedAt: null };
}

function currentApplication() {
  if (!state.filteredIds.length) return null;
  return state.applications.find((application) => application.id === state.currentId) || state.applications[0];
}

function currentIndex() {
  return state.filteredIds.indexOf(state.currentId);
}

function setSaveState(label) {
  elements.saveState.textContent = label;
  elements.saveState.dataset.state = label.toLowerCase();
}

function setFilterJob(id, patch) {
  state.filterJobs[id] = {
    id,
    prompt: "",
    filterId: null,
    running: true,
    label: "",
    processed: 0,
    total: 0,
    matches: 0,
    message: "",
    ...state.filterJobs[id],
    ...patch
  };
  renderFilterLoading();
}

function clearSoloFilter(filterId) {
  if (filterId && state.soloFilterId === filterId) {
    state.soloFilterId = null;
  }
}

function finishFilterJob(id, patch = {}) {
  clearSoloFilter(state.filterJobs[id]?.filterId);
  setFilterJob(id, { ...patch, running: false });
  window.setTimeout(() => {
    if (!state.filterJobs[id]?.running) {
      delete state.filterJobs[id];
      renderFilterLoading();
    }
  }, 1600);
}

function runningFilterJobs() {
  return Object.values(state.filterJobs).filter((job) => job.running);
}

function formatDate(value) {
  if (!value) return "No submission time";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

function createTag(label, variant = false) {
  const tag = document.createElement("span");
  tag.className = variant === true ? "tag is-strong" : variant ? `tag is-${variant}` : "tag";
  tag.textContent = label;
  return tag;
}

function sidebarSubtitle(application) {
  return [application.career_es, application.hub_track].filter(Boolean).join(" / ") || "No role";
}

function searchableText(application) {
  const note = noteFor(application.id);
  return normalize(
    [
      fullName(application),
      application.email,
      application.location,
      application.linkedin,
      application.scholar,
      application.hub_track,
      application.hub_travel,
      application.career_es,
      application.reason_es,
      application.hub_problem_es,
      application.career_en,
      application.reason_en,
      application.hub_problem_en,
      note
    ].join(" ")
  );
}

function applyFilter() {
  const query = normalize(state.search).trim();
  const conditions = activeFilterConditions();
  const useOr = state.filters.mode === "or";
  state.filteredIds = state.applications
    .filter((application) => {
      const textMatches = !query || searchableText(application).includes(query);
      const filterMatches =
        !conditions.length ||
        (useOr
          ? conditions.some((condition) => condition.matches(application))
          : conditions.every((condition) => condition.matches(application)));
      return textMatches && filterMatches;
    })
    .map((application) => application.id);

  if (!state.filteredIds.includes(state.currentId)) {
    state.currentId = state.filteredIds[0] || state.applications[0]?.id || null;
  }
}

function renderList() {
  elements.appList.textContent = "";
  const fragment = document.createDocumentFragment();

  for (const id of state.filteredIds) {
    const application = state.applications.find((item) => item.id === id);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "app-row";
    button.classList.toggle("is-active", application.id === state.currentId);
    button.classList.toggle("has-note", Boolean(noteFor(application.id).trim()));
    button.classList.toggle("is-ai-match", isAiMatch(application.id));
    button.classList.toggle("is-favorite", isFavorite(application.id));
    button.classList.toggle("is-discarded", isDiscarded(application.id));
    button.dataset.id = application.id;

    const number = document.createElement("span");
    number.className = "row-number";
    const position = document.createElement("span");
    position.textContent = String(state.applications.indexOf(application) + 1).padStart(2, "0");
    const status = document.createElement("span");
    status.className = "row-status";
    status.textContent = isFavorite(application.id) ? "F" : isDiscarded(application.id) ? "D" : "";
    number.append(position, status);

    const details = document.createElement("span");
    const name = document.createElement("span");
    name.className = "row-name";
    name.textContent = fullName(application);
    const meta = document.createElement("span");
    meta.className = "row-detail";
    meta.textContent = sidebarSubtitle(application);

    details.append(name, meta);
    button.append(number, details);
    button.addEventListener("click", () => {
      flushPendingSave();
      state.currentId = application.id;
      render();
    });
    fragment.append(button);
  }

  elements.appList.append(fragment);
  elements.filteredCount.textContent = `${state.filteredIds.length} visible`;
}

function normalizeWithMap(text) {
  let normalized = "";
  const map = [];
  let pendingSpace = false;

  for (let index = 0; index < text.length; ) {
    const char = text[index];
    const codePoint = text.codePointAt(index);
    const charLength = codePoint > 0xffff ? 2 : 1;
    const folded = char
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase();

    if (/[\p{L}\p{N}]/u.test(folded)) {
      normalized += folded;
      map.push(index);
      pendingSpace = false;
    } else if (!pendingSpace && normalized) {
      normalized += " ";
      map.push(index);
      pendingSpace = true;
    }

    index += charLength;
  }

  return { normalized: normalized.trim(), map };
}

function findQuoteRanges(text, quotes) {
  const ranges = [];
  const lowerText = text.toLowerCase();
  const normalizedText = normalizeWithMap(text);

  for (const quote of quotes) {
    const cleanQuote = String(quote || "").trim();
    if (!cleanQuote) continue;

    const exactIndex = lowerText.indexOf(cleanQuote.toLowerCase());
    if (exactIndex !== -1) {
      ranges.push([exactIndex, exactIndex + cleanQuote.length]);
      continue;
    }

    const normalizedQuote = normalizeWithMap(cleanQuote).normalized;
    if (normalizedQuote.length < 4) continue;
    const normalizedIndex = normalizedText.normalized.indexOf(normalizedQuote);
    if (normalizedIndex === -1) continue;

    const start = normalizedText.map[normalizedIndex];
    const lastNormalizedIndex = Math.min(
      normalizedIndex + normalizedQuote.length - 1,
      normalizedText.map.length - 1
    );
    const end = normalizedText.map[lastNormalizedIndex] + 1;
    if (Number.isInteger(start) && Number.isInteger(end) && end > start) {
      ranges.push([start, end]);
    }
  }

  return ranges
    .sort((first, second) => first[0] - second[0])
    .reduce((merged, range) => {
      const previous = merged[merged.length - 1];
      if (previous && range[0] <= previous[1]) {
        previous[1] = Math.max(previous[1], range[1]);
      } else {
        merged.push(range);
      }
      return merged;
    }, []);
}

function appendHighlightedText(container, text, quotes) {
  const ranges = findQuoteRanges(text, quotes);
  if (!ranges.length) {
    container.textContent = text;
    return;
  }

  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) container.append(document.createTextNode(text.slice(cursor, start)));
    const mark = document.createElement("mark");
    mark.className = "ai-evidence-mark";
    mark.textContent = text.slice(start, end);
    container.append(mark);
    cursor = end;
  }
  if (cursor < text.length) container.append(document.createTextNode(text.slice(cursor)));
}

function renderContact(application) {
  elements.contactLine.textContent = "";
  const items = [];
  if (application.email) {
    const email = document.createElement("a");
    email.href = `mailto:${application.email}`;
    email.textContent = application.email;
    items.push(email);
  }
  if (application.location) {
    const location = document.createElement("span");
    location.textContent = application.location;
    items.push(location);
  }
  if (application.linkedin) {
    const linkedin = document.createElement("a");
    linkedin.href = application.linkedin;
    linkedin.target = "_blank";
    linkedin.rel = "noreferrer";
    linkedin.textContent = "LinkedIn";
    items.push(linkedin);
  }
  if (application.scholar) {
    const scholar = document.createElement("a");
    scholar.href = application.scholar;
    scholar.target = "_blank";
    scholar.rel = "noreferrer";
    scholar.textContent = "Scholar";
    items.push(scholar);
  }
  elements.contactLine.append(...items);
}

function renderFields(application) {
  elements.fieldStack.textContent = "";
  const fragment = document.createDocumentFragment();
  const evidenceQuotes = enabledAiFilters().flatMap((filter) => {
    const result = filter.results?.[application.id];
    return result?.matches ? result.evidenceQuotes || [] : [];
  });

  for (const group of fieldGroups) {
    const field = document.createElement("section");
    field.className = "field";

    const heading = document.createElement("h3");
    heading.textContent = group.label;

    const text = document.createElement("p");
    text.className = "field-text";
    const value = application[group.key] || "";
    if (value) {
      appendHighlightedText(text, value, evidenceQuotes);
    } else {
      text.textContent = "No response";
    }
    text.classList.toggle("empty-field", !value);

    field.append(heading, text);
    fragment.append(field);
  }

  elements.fieldStack.append(fragment);
}

function hideFilterPrompt() {
  window.clearTimeout(promptPopoverTimer);
  elements.filterPromptPopover.hidden = true;
  elements.filterPromptPopover.textContent = "";
}

function scheduleHideFilterPrompt() {
  window.clearTimeout(promptPopoverTimer);
  promptPopoverTimer = window.setTimeout(hideFilterPrompt, 120);
}

function showFilterPrompt(filter) {
  window.clearTimeout(promptPopoverTimer);
  elements.filterPromptPopover.textContent = "";

  const title = document.createElement("div");
  title.className = "filter-prompt-title";
  title.textContent = filter.label || "AI Filter";

  const meta = document.createElement("div");
  meta.className = "filter-prompt-meta";
  const quality =
    filter.qualityStatus === "complete"
      ? "Opus second pass finished"
      : filter.qualityStatus === "running"
        ? "Opus second pass running in the background"
        : filter.qualityStatus === "pending"
          ? "Opus second pass pending"
        : filter.qualityStatus === "error"
          ? "Opus second pass errored"
          : "First pass";
  meta.textContent = `${quality} · ${filter.classifierModel || "unrecorded model"}`;

  const originalLabel = document.createElement("div");
  originalLabel.className = "filter-prompt-label";
  originalLabel.textContent = "Original Prompt";
  const originalPrompt = document.createElement("pre");
  originalPrompt.textContent = filter.prompt || "No original prompt.";

  const classifierLabel = document.createElement("div");
  classifierLabel.className = "filter-prompt-label";
  classifierLabel.textContent = "Classifier Prompt";
  const classifierPrompt = document.createElement("pre");
  classifierPrompt.textContent = filter.classifierPrompt || "No compiled prompt.";

  elements.filterPromptPopover.append(title, meta, originalLabel, originalPrompt, classifierLabel, classifierPrompt);
  elements.filterPromptPopover.hidden = false;
}

function renderFilterControls() {
  elements.filterChipRow.textContent = "";

  const localTags = [
    {
      id: "favorites",
      label: "Favorites",
      count: state.applications.filter((application) => isFavorite(application.id)).length,
      enabled: state.localFilters.favorites
    },
    {
      id: "discarded",
      label: "Discarded",
      count: state.applications.filter((application) => isDiscarded(application.id)).length,
      enabled: state.localFilters.discarded
    }
  ];

  for (const localFilter of localTags) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "filter-chip";
    button.classList.toggle("is-active", localFilter.enabled);
    button.classList.toggle("is-paused", !localFilter.enabled);
    button.textContent = `${localFilter.label} · ${localFilter.count}`;
    button.title = localFilter.enabled ? "Click to disable" : "Click to enable";
    button.addEventListener("click", () => {
      state.localFilters[localFilter.id] = !state.localFilters[localFilter.id];
      render();
    });
    elements.filterChipRow.append(button);
  }

  for (const filter of aiFilters()) {
    const wrapper = document.createElement("span");
    wrapper.className = "filter-chip-wrap";
    wrapper.addEventListener("mouseenter", () => showFilterPrompt(filter));
    wrapper.addEventListener("mouseleave", scheduleHideFilterPrompt);
    wrapper.addEventListener("focusin", () => showFilterPrompt(filter));
    wrapper.addEventListener("focusout", scheduleHideFilterPrompt);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "filter-chip";
    const working = isFilterWorking(filter);
    const isSolo = activeSoloFilter()?.id === filter.id;
    button.classList.toggle("is-active", filter.enabled !== false);
    button.classList.toggle("is-paused", filter.enabled === false);
    button.classList.toggle("is-loading", !filter.complete && !filter.error);
    button.classList.toggle("is-working", working);
    button.classList.toggle("is-solo", isSolo);
    button.classList.toggle("is-quality-complete", filter.qualityStatus === "complete");
    button.classList.toggle("is-quality-error", filter.qualityStatus === "error");
    const progress = filter.complete || !filter.total ? "" : ` ${filter.processed || 0}/${filter.total}`;
    if (working) {
      const spinner = document.createElement("span");
      spinner.className = "tag-spinner";
      spinner.setAttribute("aria-hidden", "true");
      button.append(spinner);
    }
    button.append(document.createTextNode(`${filter.label} · ${aiMatchCount(filter)}${progress}`));
    button.title = filter.enabled === false ? "Click to enable" : "Click to disable";
    button.addEventListener("click", () => toggleRemoteFilter(filter.id, filter.enabled === false));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "filter-remove";
    remove.textContent = "×";
    remove.title = "Delete filter";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      removeRemoteFilter(filter.id);
    });

    wrapper.append(button, remove);
    elements.filterChipRow.append(wrapper);
  }

  elements.andModeButton.classList.toggle("is-active", state.filters.mode !== "or");
  elements.orModeButton.classList.toggle("is-active", state.filters.mode === "or");
}

function renderFilterLoading() {
  const jobs = runningFilterJobs();
  if (!jobs.length) {
    elements.filterLoading.hidden = true;
    return;
  }

  const totals = jobs.reduce(
    (summary, job) => {
      summary.processed += job.processed || 0;
      summary.total += job.total || state.applications.length || 0;
      summary.matches += job.matches || 0;
      return summary;
    },
    { processed: 0, total: 0, matches: 0 }
  );
  const latest = jobs[jobs.length - 1];

  elements.filterLoading.hidden = false;
  elements.filterLoadingTitle.textContent =
    jobs.length === 1
      ? `Filtering: ${latest.label || latest.prompt || "new filter"}`
      : `${jobs.length} filters running`;
  const progress = totals.total ? `${totals.processed}/${totals.total}` : "preparing";
  const prefix = latest.message ? `${latest.message} · ` : "";
  elements.filterLoadingDetail.textContent = `${prefix}${progress} processed · ${totals.matches} matches`;
}

function renderFilterEvidence(application) {
  const soloFilter = activeSoloFilter();
  const selectedFilters = (soloFilter ? [soloFilter] : enabledAiFilters()).filter(
    (filter) => filter.results?.[application.id]
  );
  if (!selectedFilters.length) {
    elements.filterEvidence.hidden = true;
    elements.filterEvidence.textContent = "";
    return;
  }

  const filterLines = selectedFilters
    .map((filter) => ({
      filter,
      result: filter.results?.[application.id]
    }))
    .filter(({ result }) => result);

  elements.filterEvidence.hidden = false;
  elements.filterEvidence.textContent = "";
  elements.filterEvidence.className = `filter-evidence ${
    filterLines.some(({ result }) => result.matches) ? "is-match" : "is-miss"
  }`;

  for (const { filter, result } of filterLines) {
    const line = document.createElement("p");
    line.className = `filter-rationale-line ${result.matches ? "is-match" : "is-miss"}`;

    const label = document.createElement("strong");
    label.textContent = `${filter.label}: `;
    line.append(label, document.createTextNode(result.rationale || "No model rationale."));
    elements.filterEvidence.append(line);
  }
}

function renderApplication() {
  const application = currentApplication();
  if (!application) {
    elements.applicantName.textContent = "No applications";
    elements.submittedAt.textContent = "";
    elements.contactLine.textContent = "";
    elements.filterEvidence.hidden = true;
    elements.filterEvidence.textContent = "";
    elements.progressCounter.textContent = "0 / 0";
    elements.tagRow.textContent = "";
    elements.fieldStack.innerHTML = '<p class="loading">No data found.</p>';
    elements.notesInput.value = "";
    return;
  }

  const index = currentIndex();
  elements.progressCounter.textContent = `${index + 1} / ${state.filteredIds.length}`;
  elements.submittedAt.textContent = formatDate(application.submitted_at);
  elements.applicantName.textContent = fullName(application);
  renderContact(application);
  renderFilterEvidence(application);

  elements.tagRow.textContent = "";
  elements.tagRow.append(
    createTag(application.hub_track || "No track", true),
    createTag(application.hub_travel || "No travel preference"),
    createTag(application.id)
  );
  if (isFavorite(application.id)) elements.tagRow.prepend(createTag("Favorite", "favorite"));
  if (isDiscarded(application.id)) elements.tagRow.prepend(createTag("Discarded", "discarded"));
  if (isAiMatch(application.id)) elements.tagRow.prepend(createTag("AI Match", "ai-match"));

  renderFields(application);

  elements.notesInput.value = noteFor(application.id);
  setSaveState("Saved");
}

function render() {
  applyFilter();
  renderFilterControls();
  renderFilterLoading();
  renderList();
  renderApplication();
  document.querySelector(".app-row.is-active")?.scrollIntoView({ block: "nearest" });
}

async function runAiFilter(event) {
  event.preventDefault();
  const prompt = elements.aiPromptInput.value.trim();
  if (!prompt) return;

  const now = Date.now();
  if (lastFilterLaunch.prompt === prompt && now - lastFilterLaunch.at < 1200) return;
  lastFilterLaunch = { prompt, at: now };

  const jobId = crypto.randomUUID ? crypto.randomUUID() : `${now}-${Math.random()}`;
  elements.aiPromptInput.value = "";
  autoSizePromptInput();
  elements.aiFilterStatus.textContent = "Filter launched";
  setFilterJob(jobId, {
    running: true,
    prompt,
    label: "",
    processed: 0,
    total: state.applications.length,
    matches: 0,
    message: "Compiling..."
  });

  runFilterStream(prompt, jobId);
}

async function runFilterStream(prompt, jobId) {
  try {
    const response = await fetch("/api/filters/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt })
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || "Could not classify.");
    }
    await readFilterStream(response, jobId);
    elements.aiFilterStatus.textContent = "Done";
    finishFilterJob(jobId);
    render();
  } catch (error) {
    elements.aiFilterStatus.textContent = error.message;
    finishFilterJob(jobId, { message: error.message });
  }
}

function applyFilterStore(store) {
  state.filters = {
    mode: store?.mode === "or" ? "or" : "and",
    filters: Array.isArray(store?.filters) ? store.filters : []
  };
  render();
  scheduleFilterPolling();
}

async function readFilterStream(response, jobId) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Could not read the stream.");
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split("\n\n");
    buffer = chunks.pop() || "";
    for (const chunk of chunks) handleSseChunk(chunk, jobId);
  }
  if (buffer.trim()) handleSseChunk(buffer, jobId);
}

function handleSseChunk(chunk, jobId) {
  const eventLine = chunk.split("\n").find((line) => line.startsWith("event:"));
  const dataLine = chunk.split("\n").find((line) => line.startsWith("data:"));
  const event = eventLine?.slice(6).trim() || "message";
  const data = dataLine ? JSON.parse(dataLine.slice(5).trim()) : {};
  let streamError = null;

  if (event === "status") {
    elements.aiFilterStatus.textContent = data.message || "Classifying...";
    setFilterJob(jobId, { message: data.message || "Classifying..." });
  }
  if (event === "filter") {
    if (data.filter?.id) state.soloFilterId = data.filter.id;
    elements.aiFilterStatus.textContent = "Classifying 0%";
    setFilterJob(jobId, {
      filterId: data.filter?.id || null,
      label: data.filter?.label || "",
      processed: data.filter?.processed || 0,
      total: data.filter?.total || state.applications.length,
      matches: data.filter ? aiMatchCount(data.filter) : 0
    });
  }
  if (event === "batch") {
    const percent = data.total ? Math.round((data.processed / data.total) * 100) : 0;
    elements.aiFilterStatus.textContent = `Classifying ${percent}%`;
    setFilterJob(jobId, {
      label: data.filter?.label || state.filterJobs[jobId]?.label || "",
      processed: data.processed || 0,
      total: data.total || state.filterJobs[jobId]?.total || state.applications.length,
      matches: data.filter ? aiMatchCount(data.filter) : state.filterJobs[jobId]?.matches || 0
    });
  }
  if (event === "done") {
    clearSoloFilter(data.filter?.id || state.filterJobs[jobId]?.filterId);
    elements.aiFilterStatus.textContent = "First pass ready";
    setFilterJob(jobId, {
      label: data.filter?.label || state.filterJobs[jobId]?.label || "",
      processed: data.filter?.processed || state.filterJobs[jobId]?.total || 0,
      total: data.filter?.total || state.filterJobs[jobId]?.total || state.applications.length,
      matches: data.filter ? aiMatchCount(data.filter) : state.filterJobs[jobId]?.matches || 0,
      message: "First pass ready"
    });
  }
  if (event === "error") {
    clearSoloFilter(data.filter?.id || state.filterJobs[jobId]?.filterId);
    streamError = new Error(data.error || "Could not classify.");
  }
  if (data.store) {
    applyFilterStore(data.store);
  } else if (streamError) {
    render();
  }
  if (streamError) throw streamError;
}

async function toggleRemoteFilter(id, enabled) {
  try {
    if (!enabled) clearSoloFilter(id);
    const response = await fetch(`/api/filters/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Could not update filter.");
    applyFilterStore(payload);
  } catch (error) {
    elements.aiFilterStatus.textContent = error.message;
  }
}

async function removeRemoteFilter(id) {
  try {
    clearSoloFilter(id);
    const response = await fetch(`/api/filters/${encodeURIComponent(id)}`, { method: "DELETE" });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Could not delete filter.");
    applyFilterStore(payload);
  } catch (error) {
    elements.aiFilterStatus.textContent = error.message;
  }
}

async function setFilterMode(mode) {
  state.filters.mode = mode;
  render();
  try {
    const response = await fetch("/api/filters/mode", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Could not change mode.");
    applyFilterStore(payload);
  } catch (error) {
    elements.aiFilterStatus.textContent = error.message;
  }
}

async function saveCurrentReview(patch = {}) {
  const application = currentApplication();
  if (!application) return false;

  const record = setLocalReview(application.id, {
    note: elements.notesInput.value,
    ...patch,
    updatedAt: new Date().toISOString()
  });

  if (saveController) saveController.abort();
  saveController = new AbortController();
  setSaveState("Saving");

  try {
    const response = await fetch(`/api/notes/${encodeURIComponent(application.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(record),
      signal: saveController.signal
    });
    if (!response.ok) throw new Error("Could not save");
    const payload = await response.json();
    setLocalReview(application.id, payload.record);
    setSaveState("Saved");
    renderList();
    return true;
  } catch (error) {
    if (error.name === "AbortError") return false;
    setSaveState("Error");
    return false;
  }
}

function scheduleSave() {
  setSaveState("Saving");
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveCurrentReview, 450);
}

function flushPendingSave() {
  if (saveTimer) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
    saveCurrentReview();
  }
}

function toggleReviewState(kind) {
  const application = currentApplication();
  if (!application) return;

  window.clearTimeout(saveTimer);
  saveTimer = null;

  const nextValue = !Boolean(reviewFor(application.id)[kind]);
  const patch = { [kind]: nextValue };
  if (kind === "favorite" && nextValue) patch.discarded = false;
  if (kind === "discarded" && nextValue) patch.favorite = false;

  saveCurrentReview(patch);
  render();
}

function openLinkedIn() {
  const application = currentApplication();
  if (!application?.linkedin) return;
  window.open(application.linkedin, "_blank", "noopener");
}

function moveSelection(offset) {
  if (!state.filteredIds.length) return;
  flushPendingSave();
  const index = currentIndex();
  const nextIndex = Math.min(Math.max(index + offset, 0), state.filteredIds.length - 1);
  state.currentId = state.filteredIds[nextIndex];
  render();
}

async function saveAndMoveNext() {
  window.clearTimeout(saveTimer);
  saveTimer = null;
  const saved = await saveCurrentReview();
  if (!saved) return;
  moveSelection(1);
  elements.notesInput.blur();
}

function focusNotes() {
  elements.notesInput.focus();
  const end = elements.notesInput.value.length;
  elements.notesInput.setSelectionRange(end, end);
}

function autoSizePromptInput() {
  elements.aiPromptInput.style.height = "auto";
  elements.aiPromptInput.style.height = `${Math.min(elements.aiPromptInput.scrollHeight, 132)}px`;
}

function bindEvents() {
  elements.aiFilterForm.addEventListener("submit", runAiFilter);
  elements.aiPromptInput.addEventListener("input", autoSizePromptInput);
  elements.aiPromptInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      elements.aiFilterForm.requestSubmit();
    }
  });
  elements.andModeButton.addEventListener("click", () => setFilterMode("and"));
  elements.orModeButton.addEventListener("click", () => setFilterMode("or"));
  elements.filterPromptPopover.addEventListener("mouseenter", () => window.clearTimeout(promptPopoverTimer));
  elements.filterPromptPopover.addEventListener("mouseleave", scheduleHideFilterPrompt);

  elements.nextButton.addEventListener("click", () => moveSelection(1));
  elements.previousButton.addEventListener("click", () => moveSelection(-1));

  elements.notesInput.addEventListener("input", scheduleSave);
  elements.notesInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      saveAndMoveNext();
    }
  });
  elements.notesInput.addEventListener("blur", flushPendingSave);

  elements.searchInput.addEventListener("input", (event) => {
    state.search = event.target.value;
    render();
  });

  window.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    const activeElement = document.activeElement;
    const editingText =
      activeElement &&
      (activeElement.tagName === "TEXTAREA" ||
        activeElement.tagName === "INPUT" ||
        activeElement.isContentEditable);
    if (editingText) return;

    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      focusNotes();
    } else if (event.key.toLowerCase() === "d") {
      event.preventDefault();
      toggleReviewState("discarded");
    } else if (event.key.toLowerCase() === "f") {
      event.preventDefault();
      toggleReviewState("favorite");
    } else if (event.key.toLowerCase() === "l") {
      event.preventDefault();
      openLinkedIn();
    }
  });

  window.addEventListener("beforeunload", flushPendingSave);
}

async function init() {
  bindEvents();
  elements.appList.innerHTML = '<p class="loading">Loading applications...</p>';

  try {
    const response = await fetch("/api/applications");
    if (!response.ok) throw new Error("Could not load applications");
    const payload = await response.json();
    state.applications = payload.applications;
    state.filters = payload.filters || {
      mode: "and",
      filters: payload.filter ? [payload.filter] : []
    };
    state.notes = payload.notes || {};
    state.filteredIds = state.applications.map((application) => application.id);
    state.currentId = state.filteredIds[0] || null;
    render();
    scheduleFilterPolling();
  } catch (error) {
    elements.appList.innerHTML = `<p class="error">${error.message}</p>`;
  }
}

init();
