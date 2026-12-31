const results = new Map();
const jobs = new Map();
const readyListeners = new Set();
let running = 0;

export function radarLanguage(locale) {
  const tag = new Intl.Locale(locale);
  if (tag.language === "zh") return "zh-" + tag.maximize().script;
  return tag.baseName;
}

// Availability has no AbortSignal parameter. Stop waiting when the job is
// canceled/deadlined, while consuming any late resolution or rejection. Invoke
// the native method on its own API object so WebIDL receiver checks still hold.
function awaitAvailability(api, options, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => finish(reject, signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const pending = options === undefined ? api.availability() : api.availability(options);
      Promise.resolve(pending).then(value => finish(resolve, value), error => finish(reject, error));
    } catch (error) {
      finish(reject, error);
    }
  });
}

async function withModel(api, options, signal, canPrepare, onPrepared, operation, use) {
  if (typeof api?.availability !== "function" || typeof api.create !== "function") {
    return { status: "unavailable" };
  }
  const availability = await awaitAvailability(api, options, signal);
  signal.throwIfAborted();
  const needsPreparation = availability === "downloadable" || availability === "downloading";
  if (needsPreparation) {
    if (!canPrepare()) return { status: availability };
  } else if (availability !== "available") {
    return { status: "unavailable" };
  }
  let model;
  try {
    model = await api.create({ ...options, signal });
  } catch (error) {
    signal.throwIfAborted();
    // A detector download can consume the first transient gesture before the
    // translator starts. Leave the explicit preparation button available.
    if (needsPreparation && error?.name === "NotAllowedError") return { status: availability };
    throw error;
  }
  try {
    signal.throwIfAborted();
    if (typeof model?.[operation] !== "function") return { status: "unavailable" };
    if (needsPreparation) onPrepared();
    return await use(model);
  } finally {
    model?.destroy?.();
  }
}

async function translate(fields, targetLanguage, signal, canPrepare, onPrepared) {
  const parts = fields.map((field) => field.split(/(https?:\/\/\S+|www\.\S+)/gi));
  const sample = parts.flatMap((pieces) => pieces.filter((_, i) => i % 2 === 0)).join(" ");
  if (!/\p{L}/u.test(sample)) return null;

  // Existing radar feeds predominantly publish in English. Prefer the local
  // detector even for ASCII text; without it, only Latin ASCII can use that
  // English fallback. Never assume English for a different script.
  let sourceLanguage = "en";
  const needsDetection = /\p{L}/u.test(sample.replace(/[a-z]/gi, ""));
  const detector = globalThis.LanguageDetector;
  let detectorReady = false;
  if (typeof detector?.availability === "function") {
    detectorReady = (await awaitAvailability(detector, undefined, signal)) === "available";
    signal.throwIfAborted();
  }
  if (needsDetection || detectorReady) {
    const detection = await withModel(globalThis.LanguageDetector, {}, signal, canPrepare, onPrepared, "detect", async (model) => {
      const [best] = await model.detect(sample, { signal });
      if (
        !Number.isFinite(best?.confidence) || best.confidence < 0.8 ||
        !best.detectedLanguage || best.detectedLanguage === "und"
      ) {
        return { status: "unavailable" };
      }
      return { language: radarLanguage(best.detectedLanguage) };
    });
    if (!detection.language) return detection;
    sourceLanguage = detection.language;
  }
  signal.throwIfAborted();
  const source = new Intl.Locale(sourceLanguage).maximize();
  const target = new Intl.Locale(targetLanguage).maximize();
  if (source.language === target.language && source.script === target.script) return null;

  return withModel(globalThis.Translator, { sourceLanguage, targetLanguage }, signal, canPrepare, onPrepared, "translate", async (model) => {
    const translated = [];
    for (const pieces of parts) {
      for (let i = 0; i < pieces.length; i += 2) {
        const text = pieces[i].trim();
        if (!/\p{L}/u.test(text)) continue;
        signal.throwIfAborted();
        const output = await model.translate(text, { signal });
        signal.throwIfAborted();
        if (typeof output !== "string" || !output.trim()) return { status: "unavailable" };
        pieces[i] = pieces[i].replace(text, () => output.trim());
      }
      translated.push(pieces.join(""));
    }
    if (translated.every((value, i) => value === fields[i])) return null;
    return { status: "translated", fields: translated, sourceLanguage };
  });
}

function run(job) {
  job.started = true;
  running++;
  const { key, fields, target, controller, listeners } = job;
  const deadline = new AbortController();
  const notifyReady = () => { for (const notify of [...readyListeners]) notify(target); };
  // Once a usable native model was created, its language pack is independent
  // of this row. Publish that fact even if the row is detached during inference.
  const publishPrepared = () => {
    if (!job.prepared || job.preparedNotified) return;
    job.preparedNotified = true;
    notifyReady();
  };
  const cancel = () => {
    deadline.abort();
    publishPrepared();
  };
  if (controller.signal.aborted) cancel();
  else controller.signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 120_000);
  // Read activation at the actual preparation boundary, not at job creation:
  // a user may join a passive availability check, or the initial gesture may
  // expire while another local language model is downloading.
  const canPrepare = () => Boolean(job.activated && globalThis.navigator?.userActivation?.isActive !== false);
  const onPrepared = () => { job.prepared = true; };
  translate(fields, target, deadline.signal, canPrepare, onPrepared)
    .catch(() => ({ status: "unavailable" }))
    .then((result) => {
      if (controller.signal.aborted) { publishPrepared(); return; }
      jobs.delete(key);
      if (result?.status === "translated") {
        if (results.size >= 128) results.delete(results.keys().next().value);
        results.set(key, result);
      }
      for (const notify of listeners) notify(result);
      if (job.prepared) publishPrepared();
      else if (job.activated && result?.status === "translated") notifyReady();
    })
    .finally(() => {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", cancel);
      running--;
      drain();
    });
}

function drain() {
  for (const job of jobs.values()) {
    if (running >= 2) break;
    if (!job.started) run(job);
  }
}

export function watchRadarTranslation(fields, locale, notify, activated = false) {
  const target = radarLanguage(locale);
  const key = JSON.stringify([target, ...fields]);
  if (results.has(key)) {
    notify(results.get(key));
    return;
  }
  let job = jobs.get(key);
  if (!job) {
    job = { key, fields, target, controller: new AbortController(), listeners: new Set() };
    jobs.set(key, job);
  }
  job.listeners.add(notify);
  if (activated) job.activated = true;
  if (activated && !job.started && running < 2) run(job);
  else drain();
  return () => {
    job.listeners.delete(notify);
    if (!job.listeners.size && jobs.get(key) === job) {
      jobs.delete(key);
      job.controller.abort();
    }
  };
}

export function subscribeRadarTranslationReady(notify) {
  readyListeners.add(notify);
  return () => readyListeners.delete(notify);
}
