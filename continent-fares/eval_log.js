/** Hover-based eval log: store rows, summarize, compare, export. */

import { COMPARE_MODEL, PRIMARY_MODEL, fetchItinerary, isQuotaError } from './itinerary.js';

const STORAGE_KEY = 'evalLog';

export async function loadEvalLog() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
}

async function saveEvalLog(rows) {
  await chrome.storage.local.set({ [STORAGE_KEY]: rows });
}

export async function appendEvalRow(row) {
  const rows = await loadEvalLog();
  rows.push({
    at: new Date().toISOString(),
    city: row.city,
    country: row.country,
    model: row.model,
    success: Boolean(row.success),
    validJson: Boolean(row.validJson),
    retried: Boolean(row.retried),
    latencyMs: Number(row.latencyMs) || 0,
    inputTokens: Number(row.inputTokens) || 0,
    outputTokens: Number(row.outputTokens) || 0,
    costNote: row.costNote || '$0 / free tier',
    error: row.error || '',
    source: row.source || 'hover',
  });
  await saveEvalLog(rows);
  return rows;
}

export async function clearEvalLog() {
  await saveEvalLog([]);
}

function summarizeModel(rows, model) {
  const subset = rows.filter((row) => row.model === model);
  const n = subset.length;
  if (!n) {
    return {
      model,
      n: 0,
      successRate: null,
      validJsonRate: null,
      avgLatencyMs: null,
      inputTokens: 0,
      outputTokens: 0,
      costNote: '$0 / free tier',
    };
  }
  const success = subset.filter((row) => row.success).length;
  const valid = subset.filter((row) => row.validJson).length;
  const latency = subset.reduce((sum, row) => sum + row.latencyMs, 0);
  return {
    model,
    n,
    successRate: success / n,
    validJsonRate: valid / n,
    avgLatencyMs: Math.round(latency / n),
    inputTokens: subset.reduce((sum, row) => sum + row.inputTokens, 0),
    outputTokens: subset.reduce((sum, row) => sum + row.outputTokens, 0),
    costNote: '$0 / free tier',
  };
}

export function summarizeEval(rows) {
  return [PRIMARY_MODEL, COMPARE_MODEL].map((model) => summarizeModel(rows, model));
}

const MODEL_LABELS = {
  [PRIMARY_MODEL]: '3.5 Flash-Lite',
  [COMPARE_MODEL]: '3.1 Flash-Lite',
};

function pct(value) {
  return value == null ? '—' : `${Math.round(value * 100)}%`;
}

/** Compact rows for the Settings HTML table. */
export function summaryTableRows(summaries) {
  return summaries.map((row) => ({
    model: MODEL_LABELS[row.model] || row.model,
    n: String(row.n),
    success: pct(row.successRate),
    validJson: pct(row.validJsonRate),
    latency: row.avgLatencyMs == null ? '—' : `${row.avgLatencyMs}ms`,
    tokens: row.n ? `${row.inputTokens}/${row.outputTokens}` : '—',
    cost: row.n ? '$0' : '—',
  }));
}

/** Latest failed runs with an error message (newest first). */
export function recentEvalFailures(rows, limit = 8) {
  return rows
    .filter((row) => !row.success && row.error)
    .slice(-limit)
    .reverse()
    .map((row) => ({
      model: MODEL_LABELS[row.model] || row.model,
      city: row.city,
      country: row.country,
      error: row.error,
      source: row.source || 'hover',
    }));
}

/** Cities already hovered with the primary model, not yet compared. */
export function destinationsNeedingCompare(rows) {
  const primary = new Map();
  const compared = new Set();
  for (const row of rows) {
    const key = `${row.city}|${row.country}`;
    if (row.model === PRIMARY_MODEL && row.success) primary.set(key, { city: row.city, country: row.country });
    if (row.model === COMPARE_MODEL) compared.add(key);
  }
  return [...primary.entries()].filter(([key]) => !compared.has(key)).map(([, value]) => value);
}

export async function runComparePass({ apiKey, onProgress, onRow, signal } = {}) {
  const rows = await loadEvalLog();
  const todo = destinationsNeedingCompare(rows);
  if (!todo.length) return { ran: 0, failed: 0, rows: await loadEvalLog() };

  let ran = 0;
  let failed = 0;
  for (let index = 0; index < todo.length; index++) {
    const destination = todo[index];
    if (signal?.aborted) break;
    onProgress?.(`Comparing ${destination.city} (${index + 1}/${todo.length})…`);

    // One attempt, streamed, 12s cap — fail fast if the compare model stalls.
    const result = await fetchItinerary({
      apiKey,
      model: COMPARE_MODEL,
      city: destination.city,
      country: destination.country,
      mode: 'stream',
      signal,
      maxAttempts: 1,
      timeoutMs: 12000,
      onChunk: (raw) => onProgress?.(`Comparing ${destination.city}… ${Math.min(raw.length, 48)} chars`),
    });
    await appendEvalRow({ ...result, source: 'compare' });
    await onRow?.();
    if (result.success) ran++;
    else failed++;
    onProgress?.(
      result.success
        ? `Done ${destination.city} (${index + 1}/${todo.length}).`
        : `Failed ${destination.city}: ${result.error || 'invalid reply'}`,
    );
    // Further compares will fail the same way until the daily free-tier reset.
    if (!result.success && isQuotaError(result.error)) {
      onProgress?.(
        `Stopped early: free-tier quota exceeded for 3.1 Flash-Lite (${failed} failed). Retry after the reset window.`,
      );
      break;
    }
  }
  return { ran, failed, rows: await loadEvalLog() };
}

export function exportEvalCsv(rows) {
  const header = [
    'at',
    'city',
    'country',
    'model',
    'success',
    'valid_json',
    'retried',
    'latency_ms',
    'input_tokens',
    'output_tokens',
    'cost',
    'source',
    'error',
  ];
  const escape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push(
      [
        row.at,
        row.city,
        row.country,
        row.model,
        row.success,
        row.validJson,
        row.retried,
        row.latencyMs,
        row.inputTokens,
        row.outputTokens,
        row.costNote,
        row.source,
        row.error,
      ]
        .map(escape)
        .join(','),
    );
  }
  return lines.join('\n');
}
