/** Gemini itinerary: stream → validate JSON schema → retry once on failure. */

export const PRIMARY_MODEL = 'gemini-3.5-flash-lite';
export const COMPARE_MODEL = 'gemini-3.1-flash-lite';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export const ITINERARY_SCHEMA = {
  type: 'object',
  properties: {
    city: { type: 'string', description: 'Destination city name' },
    country: { type: 'string', description: 'Destination country name' },
    tagline: { type: 'string', description: 'One short hook, at most 12 words' },
    day_plan: {
      type: 'array',
      description: 'Exactly three short stop ideas for a half-day stroll',
      items: { type: 'string' },
      minItems: 3,
      maxItems: 3,
    },
    tip: { type: 'string', description: 'One practical tip, at most 20 words' },
  },
  required: ['city', 'country', 'tagline', 'day_plan', 'tip'],
};

function wordCount(text) {
  return String(text).trim().split(/\s+/).filter(Boolean).length;
}

/** Returns null if valid, otherwise an error message for the retry prompt. */
export function validateItinerary(data, expectedCity, expectedCountry) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return 'Response must be a JSON object.';
  }
  for (const key of ITINERARY_SCHEMA.required) {
    if (!(key in data)) return `Missing required field: ${key}.`;
  }
  if (typeof data.city !== 'string' || !data.city.trim()) return 'city must be a non-empty string.';
  if (typeof data.country !== 'string' || !data.country.trim()) return 'country must be a non-empty string.';
  if (typeof data.tagline !== 'string' || !data.tagline.trim()) return 'tagline must be a non-empty string.';
  if (typeof data.tip !== 'string' || !data.tip.trim()) return 'tip must be a non-empty string.';
  if (!Array.isArray(data.day_plan) || data.day_plan.length !== 3) {
    return 'day_plan must be an array of exactly 3 strings.';
  }
  if (data.day_plan.some((item) => typeof item !== 'string' || !item.trim())) {
    return 'Each day_plan item must be a non-empty string.';
  }
  if (wordCount(data.tagline) > 12) return 'tagline must be 12 words or fewer.';
  if (wordCount(data.tip) > 20) return 'tip must be 20 words or fewer.';
  if (data.day_plan.some((item) => wordCount(item) > 18)) {
    return 'Each day_plan item must be 18 words or fewer.';
  }
  // Soft check: city/country should match the hovered fare (case-insensitive).
  if (expectedCity && data.city.trim().toLowerCase() !== expectedCity.trim().toLowerCase()) {
    return `city must be "${expectedCity}".`;
  }
  if (expectedCountry && data.country.trim().toLowerCase() !== expectedCountry.trim().toLowerCase()) {
    return `country must be "${expectedCountry}".`;
  }
  return null;
}

function buildPrompt(city, country, validationError) {
  const base = [
    `Write a under-1-minute travel idea for a first-time visitor to ${city}, ${country}.`,
    'Return JSON only that matches the schema.',
    'Keep it practical and specific to this city. No booking advice.',
    'day_plan: exactly 3 short stops for roughly half a day.',
  ].join(' ');
  if (!validationError) return base;
  return `${base}\n\nYour previous reply failed validation: ${validationError}\nFix every issue and return valid JSON only.`;
}

function buildBody(prompt) {
  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 1024,
      responseMimeType: 'application/json',
      responseSchema: ITINERARY_SCHEMA,
    },
  };
}

const DEFAULT_TIMEOUT_MS = 12000;

/** Abort the request if Gemini takes too long (common when thinking models stall). */
function withTimeout(signal, ms = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(`Timed out after ${Math.round(ms / 1000)}s`), ms);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

function abortMessage(err) {
  if (!err) return 'Cancelled';
  if (typeof err === 'string') {
    return /aborted without reason/i.test(err) ? 'Cancelled' : err;
  }
  const message = err.message || '';
  if (!message || /aborted without reason/i.test(message)) return 'Cancelled';
  return message;
}

/** Shorten long Gemini API errors for the eval UI / CSV. */
export function formatModelError(message) {
  const text = String(message || '').trim();
  if (!text) return '';
  if (/aborted without reason/i.test(text)) return 'Cancelled';
  if (/quota|rate.?limit|exceeded your current quota/i.test(text)) {
    const retry = text.match(/retry in\s+([0-9]+h[0-9]+m[0-9]+)/i)?.[1];
    return retry
      ? `Free-tier daily quota exceeded for this model. Retry in ${retry}.`
      : 'Free-tier daily quota exceeded for this model.';
  }
  return text;
}

export function isQuotaError(message) {
  return /quota|rate.?limit|exceeded your current quota/i.test(String(message || ''));
}

function extractText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  // Gemini 3.x may return thinking parts; only keep visible answer text.
  return parts
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

function extractUsage(payload) {
  const usage = payload?.usageMetadata || {};
  return {
    inputTokens: Number(usage.promptTokenCount) || 0,
    outputTokens: Number(usage.candidatesTokenCount) || Number(usage.totalTokenCount) || 0,
  };
}

async function readError(response) {
  try {
    const body = await response.json();
    return body?.error?.message || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

/** One streaming call. Invokes onChunk(accumulatedText) as tokens arrive. */
async function streamOnce(apiKey, model, prompt, { signal, onChunk, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const timeout = withTimeout(signal, timeoutMs);
  try {
    const url = `${API_BASE}/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildBody(prompt)),
      signal: timeout.signal,
    });
    if (!response.ok) throw new Error(await readError(response));
    if (!response.body) throw new Error('Streaming is not available in this browser.');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let raw = '';
    let usage = { inputTokens: 0, outputTokens: 0 };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n');
      buffer = chunks.pop() || '';

      for (const line of chunks) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let payload;
        try {
          payload = JSON.parse(data);
        } catch {
          continue;
        }
        const piece = extractText(payload);
        if (piece) {
          raw += piece;
          onChunk?.(raw);
        }
        const nextUsage = extractUsage(payload);
        if (nextUsage.inputTokens || nextUsage.outputTokens) usage = nextUsage;
      }
    }

    return { raw, usage };
  } finally {
    timeout.clear();
  }
}

/** Non-streaming call (used for the compare-model pass). */
async function generateOnce(apiKey, model, prompt, { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const timeout = withTimeout(signal, timeoutMs);
  try {
    const url = `${API_BASE}/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildBody(prompt)),
      signal: timeout.signal,
    });
    if (!response.ok) throw new Error(await readError(response));
    const payload = await response.json();
    return { raw: extractText(payload), usage: extractUsage(payload) };
  } finally {
    timeout.clear();
  }
}

function parseJsonLoose(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Empty model reply.');
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('Reply was not valid JSON.');
  }
}

/**
 * Fetch an itinerary with schema validation and one retry.
 * @param {'stream'|'once'} mode
 */
export async function fetchItinerary({
  apiKey,
  model,
  city,
  country,
  mode = 'stream',
  signal,
  onChunk,
  maxAttempts = 2,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!apiKey) throw new Error('Add GEMINI_API_KEY to the .env file in the extension folder.');

  const started = performance.now();
  let retried = false;
  let validationError = null;
  let raw = '';
  let usage = { inputTokens: 0, outputTokens: 0 };
  let itinerary = null;
  let success = false;
  let validJson = false;
  let aborted = false;
  let error = '';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt === 1) retried = true;
    const prompt = buildPrompt(city, country, validationError);
    try {
      const result =
        mode === 'stream'
          ? await streamOnce(apiKey, model, prompt, { signal, onChunk, timeoutMs })
          : await generateOnce(apiKey, model, prompt, { signal, timeoutMs });
      raw = result.raw;
      usage = {
        inputTokens: usage.inputTokens + result.usage.inputTokens,
        outputTokens: usage.outputTokens + result.usage.outputTokens,
      };
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        aborted = true;
        error = abortMessage(signal?.reason || err);
        break;
      }
      error = formatModelError(err.message || 'Request failed.');
      break;
    }

    try {
      itinerary = parseJsonLoose(raw);
      validJson = true;
    } catch (err) {
      validJson = false;
      validationError = err.message;
      error = validationError;
      continue;
    }

    validationError = validateItinerary(itinerary, city, country);
    if (!validationError) {
      success = true;
      error = '';
      break;
    }
    error = validationError;
    onChunk?.(`Validation failed: ${validationError}\nRetrying…\n`);
  }

  return {
    city,
    country,
    model,
    success,
    validJson,
    aborted,
    retried,
    latencyMs: Math.round(performance.now() - started),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costNote: '$0 / free tier',
    error: formatModelError(error),
    raw,
    itinerary,
  };
}

export function formatItineraryCard(itinerary) {
  const lines = [
    itinerary.tagline,
    '',
    ...itinerary.day_plan.map((item, index) => `${index + 1}. ${item}`),
    '',
    `Tip: ${itinerary.tip}`,
  ];
  return lines.join('\n');
}
