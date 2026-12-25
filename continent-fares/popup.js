import { loadEnv } from './env.js';
import {
  PRIMARY_MODEL,
  formatItineraryCard,
  formatModelError,
  fetchItinerary,
} from './itinerary.js';
import {
  appendEvalRow,
  clearEvalLog,
  destinationsNeedingCompare,
  exportEvalCsv,
  loadEvalLog,
  recentEvalFailures,
  summaryTableRows,
  runComparePass,
  summarizeEval,
} from './eval_log.js';
import { runAgentPlan } from './agent_client.js';

const API_URL = 'https://api.travelpayouts.com/aviasales/v3/prices_for_dates';
const BOOKING_SITE = 'https://www.aviasales.com';
const MONTHS_AHEAD = 6;
const FARES_PER_CONTINENT = 5;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const HOVER_DELAY_MS = 300;

const CONTINENTS = {
  AS: 'Asia',
  EU: 'Europe',
  AF: 'Africa',
  NA: 'North America',
  SA: 'South America',
  OC: 'Oceania',
};

const $ = (id) => document.getElementById(id);

let places = {};
let countries = {};
let airlines = {};
let originOptions = [];
let settings = null;
let cache = null;
let pickedOrigin = null;
let loading = false;
let env = {};
let geminiKey = '';

const itineraryCache = new Map(); // key -> validated itinerary result
let hoverTimer = null;
let hoverController = null;
let panelPinnedTo = null;
let currentFare = null;
let agentController = null;

// ---------- helpers ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const pad = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function searchWindow() {
  const start = new Date();
  const end = new Date(start.getFullYear(), start.getMonth() + MONTHS_AHEAD, start.getDate());
  if (end.getDate() !== start.getDate()) end.setDate(0);

  const months = [];
  for (let i = 0; i <= MONTHS_AHEAD; i++) {
    const month = new Date(start.getFullYear(), start.getMonth() + i, 1);
    months.push(`${month.getFullYear()}-${pad(month.getMonth() + 1)}`);
  }
  return { start: isoDay(start), end: isoDay(end), months };
}

function formatDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatPrice(amount, currency) {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${Math.round(amount)} ${currency}`;
  }
}

function formatStops(transfers) {
  if (transfers === 0) return 'Non-stop';
  if (transfers === 1) return '1 stop';
  return Number.isFinite(transfers) ? `${transfers} stops` : '';
}

function formatAge(timestamp) {
  const minutes = Math.round((Date.now() - timestamp) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'} ago`;
}

function placeLabel(code) {
  const place = places[code];
  return place ? `${place[0]} (${code})` : code;
}

const cacheKey = () => `${settings.origin}|${settings.currency}`;
const itineraryKey = (city, country) => `${city}|${country}|${PRIMARY_MODEL}`;

// ---------- fare loading ----------

async function fetchMonth(month) {
  const params = new URLSearchParams({
    origin: settings.origin,
    departure_at: month,
    one_way: 'true',
    unique: 'true',
    sorting: 'price',
    direct: 'false',
    currency: settings.currency.toLowerCase(),
    limit: '1000',
    page: '1',
  });

  let response;
  try {
    response = await fetch(`${API_URL}?${params}`, { headers: { 'X-Access-Token': settings.token } });
  } catch {
    throw new Error('Could not reach the fare service. Check your internet connection.');
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error('The API token was rejected. Check it in Settings.');
  }
  if (response.status === 429) {
    throw new Error('Too many requests to the fare service. Try again in a minute.');
  }

  let body = null;
  try {
    body = await response.json();
  } catch {
    // handled below
  }
  if (!response.ok || !body || body.success === false) {
    throw new Error(body?.error || `The fare service returned an error (HTTP ${response.status}).`);
  }
  return body;
}

async function loadFares() {
  const { start, end, months } = searchWindow();
  const results = await Promise.allSettled(months.map(fetchMonth));
  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length === results.length) throw failures[0].reason;

  let currency = settings.currency;
  const cheapest = new Map();
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    if (typeof result.value.currency === 'string') currency = result.value.currency.toUpperCase();
    const tickets = Array.isArray(result.value.data) ? result.value.data : [];
    for (const ticket of tickets) {
      const day = String(ticket.departure_at || '').slice(0, 10);
      const price = Number(ticket.price);
      if (!ticket.destination || !Number.isFinite(price) || day < start || day > end) continue;
      const known = cheapest.get(ticket.destination);
      if (known && known.price <= price) continue;
      cheapest.set(ticket.destination, {
        destination: ticket.destination,
        airport: ticket.destination_airport,
        price,
        day,
        airline: ticket.airline,
        transfers: ticket.transfers,
        link: typeof ticket.link === 'string' && ticket.link.startsWith('/') ? ticket.link : null,
      });
    }
  }

  return {
    key: cacheKey(),
    fetchedAt: Date.now(),
    currency,
    failedMonths: failures.length,
    totalMonths: months.length,
    fares: [...cheapest.values()],
  };
}

function groupByContinent(fares) {
  const homeCountry = places[settings.origin]?.[1];
  const groups = Object.fromEntries(Object.keys(CONTINENTS).map((code) => [code, []]));
  let unplaced = 0;

  for (const fare of fares) {
    const place = places[fare.destination] || places[fare.airport];
    const country = place && countries[place[1]];
    if (!country || !groups[country[1]]) {
      unplaced++;
      continue;
    }
    if (settings.skipDomestic && place[1] === homeCountry) continue;
    groups[country[1]].push({ ...fare, city: place[0], country: country[0] });
  }

  for (const list of Object.values(groups)) list.sort((a, b) => a.price - b.price);
  return { groups, unplaced };
}

// ---------- itinerary hover ----------

function showItineraryPanel({ title, meta, body, streaming }) {
  const panel = $('itinerary-panel');
  panel.hidden = false;
  panel.classList.add('is-open');
  $('itinerary-title').textContent = title;
  $('itinerary-meta').textContent = meta || '';
  const bodyEl = $('itinerary-body');
  bodyEl.textContent = body || '';
  bodyEl.classList.toggle('streaming', Boolean(streaming));
}

function resetItinerarySlot() {
  cancelHoverWork();
  const panel = $('itinerary-panel');
  panel.hidden = false;
  panel.classList.remove('is-open');
  $('itinerary-title').textContent = 'Travel idea';
  $('itinerary-meta').textContent = 'Hover a city';
  $('itinerary-body').textContent = '';
  $('itinerary-body').classList.remove('streaming');
  panelPinnedTo = null;
  currentFare = null;
  $('agent-controls').hidden = true;
}

function ensureItinerarySlot() {
  // Keep a fixed-height slot so opening/streaming never shifts the fare list.
  const panel = $('itinerary-panel');
  panel.hidden = false;
  if (!panel.classList.contains('is-open')) {
    $('itinerary-title').textContent = 'Travel idea';
    $('itinerary-meta').textContent = 'Hover a city';
    $('itinerary-body').textContent = '';
    $('itinerary-body').classList.remove('streaming');
  }
}

function cancelHoverWork() {
  clearTimeout(hoverTimer);
  hoverTimer = null;
  if (hoverController) {
    hoverController.abort('Cancelled');
    hoverController = null;
  }
}

async function loadItineraryForFare(fare) {
  currentFare = fare;
  $('agent-controls').hidden = false;
  const key = itineraryKey(fare.city, fare.country);
  const cached = itineraryCache.get(key);
  if (cached?.success && cached.itinerary) {
    showItineraryPanel({
      title: `${fare.city}, ${fare.country}`,
      meta: 'cached',
      body: formatItineraryCard(cached.itinerary),
      streaming: false,
    });
    return;
  }

  panelPinnedTo = key;
  showItineraryPanel({
    title: `${fare.city}, ${fare.country}`,
    meta: PRIMARY_MODEL,
    body: 'Asking Gemini…',
    streaming: true,
  });

  hoverController = new AbortController();
  const result = await fetchItinerary({
    apiKey: geminiKey,
    model: PRIMARY_MODEL,
    city: fare.city,
    country: fare.country,
    mode: 'stream',
    signal: hoverController.signal,
    onChunk: (raw) => {
      if (panelPinnedTo !== key) return;
      showItineraryPanel({
        title: `${fare.city}, ${fare.country}`,
        meta: 'streaming…',
        body: raw,
        streaming: true,
      });
    },
  });

  // Don't pollute the eval log with hover aborts (user moved to another city).
  if (!result.aborted) {
    await appendEvalRow({ ...result, source: 'hover' });
    await refreshEvalTable();
  }

  if (panelPinnedTo !== key) return;

  if (result.success && result.itinerary) {
    itineraryCache.set(key, result);
    showItineraryPanel({
      title: `${fare.city}, ${fare.country}`,
      meta: `${result.latencyMs} ms`,
      body: formatItineraryCard(result.itinerary),
      streaming: false,
    });
  } else if (!result.aborted) {
    showItineraryPanel({
      title: `${fare.city}, ${fare.country}`,
      meta: 'failed',
      body: result.error || 'Could not build an itinerary.',
      streaming: false,
    });
  }
}

function bindFareHover(row, fare) {
  // After the delay, the panel pins and stays open. Layout no longer shifts
  // (fixed-height panel), so hover is stable; leave only cancels a pending delay.
  row.addEventListener('mouseenter', () => {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      const previous = hoverController;
      hoverController = null;
      previous?.abort('Cancelled');
      loadItineraryForFare(fare).catch((error) => {
        if (error?.name === 'AbortError') return;
        showItineraryPanel({
          title: `${fare.city}, ${fare.country}`,
          meta: 'error',
          body: error.message || 'Something went wrong.',
          streaming: false,
        });
      });
    }, HOVER_DELAY_MS);
  });

  row.addEventListener('mouseleave', () => {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  });
}

// ---------- agent: trip estimate ----------

const STEP_LABELS = {
  user: '🧑 Query',
  thought: '💭 Thinking',
  text: '🤖 Gemini',
  tool_call: '🔧 Tool call',
  tool_result: '✅ Tool result',
  final: '🏁 Final answer',
  error: '⚠️ Error',
};

function addAgentStep(kind, label, text, extraClass = '') {
  const list = $('agent-steps');
  list.querySelector('.pending')?.remove();
  const item = el('li', `agent-step ${kind} ${extraClass}`.trim());
  item.append(el('span', 'agent-step-label', label), el('pre', '', text));
  list.append(item);
  item.scrollIntoView({ block: 'end' });
  return item;
}

function renderAgentStep(step) {
  if (step.type === 'tool_call') {
    addAgentStep('tool_call', `${STEP_LABELS.tool_call} · ${step.name}`, JSON.stringify(step.args, null, 2));
  } else if (step.type === 'tool_result') {
    const label = step.ok ? `${STEP_LABELS.tool_result} · ${step.name}` : `❌ Tool error · ${step.name}`;
    addAgentStep('tool_result', label, JSON.stringify(step.result, null, 2), step.ok ? '' : 'failed');
  } else {
    const label = step.step ? `${STEP_LABELS[step.type]} · call ${step.step}` : STEP_LABELS[step.type];
    addAgentStep(step.type, label, step.text || '');
  }
  if (step.type !== 'final' && step.type !== 'error') {
    addAgentStep('pending', 'Working', '', 'pending');
  }
}

function showAgentView() {
  $('results').hidden = true;
  $('agent-view').hidden = false;
  $('refresh').hidden = true;
  $('open-settings').hidden = true;
}

function leaveAgentView() {
  agentController?.abort('Cancelled');
  agentController = null;
  $('agent-view').hidden = true;
  showResults();
}

async function onAgentRun() {
  const fare = currentFare;
  if (!fare) return;
  const place = places[fare.destination] || places[fare.airport];
  const origin = places[settings.origin];
  const days = Number($('agent-days').value);
  const style = $('agent-style').value;

  showAgentView();
  $('agent-title').textContent = `${days}-day trip · ${fare.city}`;
  $('agent-meta').textContent = 'Agent running… keep this popup open';
  $('agent-steps').replaceChildren();
  addAgentStep('pending', 'Starting agent', '', 'pending');

  agentController = new AbortController();
  const started = Date.now();
  let toolCalls = 0;
  try {
    await runAgentPlan({
      body: {
        origin: settings.origin,
        origin_city: origin?.[0] || settings.origin,
        origin_country_code: origin?.[1] || 'IN',
        destination: fare.destination,
        city: fare.city,
        country: fare.country,
        country_code: place?.[1] || '',
        days,
        style,
        currency: settings.currency,
        travelpayouts_token: settings.token || '',
      },
      signal: agentController.signal,
      onStep: (step) => {
        if (step.type === 'tool_call') toolCalls++;
        renderAgentStep(step);
      },
    });
    $('agent-meta').textContent = `Done in ${Math.round((Date.now() - started) / 1000)} s · ${toolCalls} tool calls`;
  } catch (error) {
    if (error?.name === 'AbortError') return;
    addAgentStep('error', STEP_LABELS.error, error.message || 'Agent failed.');
    $('agent-meta').textContent = 'Failed';
  } finally {
    $('agent-steps').querySelector('.pending')?.remove();
    agentController = null;
  }
}

// ---------- results view ----------

function setStatus(message, isError = false) {
  const status = $('status');
  status.hidden = !message;
  status.textContent = message || '';
  status.classList.toggle('error', isError);
}

function renderFare(fare, currency) {
  const row = el(fare.link ? 'a' : 'div', 'fare');
  if (fare.link) {
    row.href = BOOKING_SITE + fare.link;
    row.target = '_blank';
    row.rel = 'noopener';
    row.title = 'Click to open booking search · hover for a short itinerary';
  }
  const details = [formatDay(fare.day), formatStops(fare.transfers), airlines[fare.airline] || fare.airline];
  row.append(
    el('span', 'fare-place', `${fare.city}, ${fare.country}`),
    el('span', 'fare-price', formatPrice(fare.price, currency)),
    el('span', 'fare-details', details.filter(Boolean).join(' · ')),
  );
  bindFareHover(row, fare);
  return row;
}

function renderResults() {
  const container = $('continents');
  container.replaceChildren();
  $('footnote').textContent = '';
  ensureItinerarySlot();
  if (!cache || cache.key !== cacheKey()) return;

  const { groups, unplaced } = groupByContinent(cache.fares);
  const order = Object.keys(CONTINENTS).sort((a, b) => {
    const priceA = groups[a][0]?.price ?? Infinity;
    const priceB = groups[b][0]?.price ?? Infinity;
    return priceA - priceB;
  });

  for (const code of order) {
    const fares = groups[code].slice(0, FARES_PER_CONTINENT);
    const best = fares[0];
    const section = el('details', best ? '' : 'empty');
    const summary = el('summary');
    summary.append(
      el('span', 'continent-name', CONTINENTS[code]),
      el('span', 'continent-price', best ? formatPrice(best.price, cache.currency) : 'No fares found'),
      el('span', 'continent-best', best ? `${best.city}, ${best.country} · ${formatDay(best.day)}` : ''),
    );
    section.append(summary);
    if (best) {
      for (const fare of fares) section.append(renderFare(fare, cache.currency));
    } else {
      summary.addEventListener('click', (event) => event.preventDefault());
    }
    container.append(section);
  }

  const notes = [
    'Cheapest one-way fares other travellers found on Aviasales in the last 48 hours; the live price can differ.',
    'Hover a city for a short itinerary (pins at the top); click to open the booking search.',
    `Updated ${formatAge(cache.fetchedAt)}.`,
  ];
  if (cache.failedMonths) {
    notes.push(`${cache.failedMonths} of ${cache.totalMonths} months could not be loaded, so some fares may be missing.`);
  }
  if (unplaced) {
    notes.push(`${unplaced} destination${unplaced === 1 ? '' : 's'} could not be matched to a continent and ${unplaced === 1 ? 'was' : 'were'} left out.`);
  }
  if (!geminiKey) {
    notes.push('Add GEMINI_API_KEY to .env to enable itinerary ideas.');
  }
  $('footnote').textContent = notes.join(' ');
}

async function refresh() {
  if (loading) return;
  loading = true;
  $('refresh').disabled = true;
  setStatus('Loading fares…');
  try {
    cache = await loadFares();
    await chrome.storage.local.set({ cache });
    setStatus(cache.fares.length ? '' : 'The fare service has no recent prices from this city. Try a larger airport nearby.');
    renderResults();
  } catch (error) {
    setStatus(error.message || 'Something went wrong while loading fares.', true);
  } finally {
    loading = false;
    $('refresh').disabled = false;
  }
}

function showResults() {
  $('settings').hidden = true;
  $('results').hidden = false;
  $('refresh').hidden = false;
  $('open-settings').hidden = false;
  $('subtitle').textContent = `From ${placeLabel(settings.origin)} · one-way · departing by ${formatDay(searchWindow().end)}`;

  const usable = cache && cache.key === cacheKey();
  renderResults();
  if (!usable || Date.now() - cache.fetchedAt > CACHE_TTL_MS) refresh();
}

// ---------- settings + eval ----------

function renderEvalFailures(rows) {
  const list = $('eval-errors');
  const failures = recentEvalFailures(rows);
  list.replaceChildren();
  if (!failures.length) {
    list.hidden = true;
    return;
  }
  list.hidden = false;
  for (const fail of failures) {
    const li = el('li');
    li.textContent = `${fail.model} · ${fail.city}: ${formatModelError(fail.error)}`;
    list.append(li);
  }
}

async function refreshEvalTable({ preserveStatus = false } = {}) {
  const rows = await loadEvalLog();
  const empty = $('eval-empty');
  const wrap = $('eval-table-wrap');
  const body = $('eval-table-body');
  body.replaceChildren();

  if (!rows.length) {
    empty.hidden = false;
    empty.textContent = 'No hover rows yet. Hover cities on the fare list first.';
    wrap.hidden = true;
  } else {
    empty.hidden = true;
    wrap.hidden = false;
    for (const row of summaryTableRows(summarizeEval(rows))) {
      const tr = el('tr');
      for (const value of [row.model, row.n, row.success, row.validJson, row.latency, row.tokens, row.cost]) {
        tr.append(el('td', '', value));
      }
      body.append(tr);
    }
  }

  renderEvalFailures(rows);

  const pending = destinationsNeedingCompare(rows).length;
  $('compare-models').disabled = !geminiKey || pending === 0;
  $('export-eval').disabled = rows.length === 0;
  $('clear-eval').disabled = rows.length === 0;
  if (!preserveStatus) {
    $('eval-status').textContent = geminiKey
      ? pending
        ? `${pending} hovered ${pending === 1 ? 'city' : 'cities'} ready to compare with 3.1 Flash-Lite.`
        : rows.length
          ? 'Compare is up to date for hovered cities.'
          : ''
      : 'GEMINI_API_KEY missing from .env — itinerary eval is off.';
  }
}

function showSettings() {
  const firstRun = !settings;
  $('results').hidden = true;
  $('settings').hidden = false;
  $('refresh').hidden = true;
  $('open-settings').hidden = true;
  $('cancel-settings').hidden = firstRun;
  $('settings-error').hidden = true;
  $('subtitle').textContent = firstRun ? 'Set up once to see fares.' : 'Settings';

  pickedOrigin = settings?.origin ?? null;
  $('origin-input').value = pickedOrigin ? placeLabel(pickedOrigin) : '';
  $('origin-suggestions').replaceChildren();
  $('currency').value = settings?.currency ?? 'INR';
  $('token').value = settings?.token ?? '';
  $('skip-domestic').checked = settings?.skipDomestic ?? true;
  refreshEvalTable();
  $('origin-input').focus();
}

function suggestOrigins() {
  const query = $('origin-input').value.trim().toLowerCase();
  const list = $('origin-suggestions');
  list.replaceChildren();
  pickedOrigin = null;
  if (query.length < 2) return;

  const starts = [];
  const contains = [];
  for (const option of originOptions) {
    if (option.codeLower === query || option.nameLower.startsWith(query)) starts.push(option);
    else if (option.nameLower.includes(query)) contains.push(option);
    if (starts.length >= 6) break;
  }

  for (const option of [...starts, ...contains].slice(0, 6)) {
    const button = el('button', '', `${option.name} (${option.code}), ${option.country}`);
    button.type = 'button';
    button.addEventListener('click', () => {
      pickedOrigin = option.code;
      $('origin-input').value = `${option.name} (${option.code})`;
      list.replaceChildren();
    });
    const item = el('li');
    item.append(button);
    list.append(item);
  }
}

async function saveSettings(event) {
  event.preventDefault();
  const error = $('settings-error');
  const typedCode = $('origin-input').value.trim().toUpperCase();
  const origin = pickedOrigin || (places[typedCode] ? typedCode : null);
  const token = $('token').value.trim() || env.TRAVELPAYOUTS_TOKEN || '';

  let problem = '';
  if (!origin) problem = 'Pick your departure city from the suggestions, or type its 3-letter airport code.';
  else if (!token) problem = 'Paste your Travelpayouts API token.';
  error.hidden = !problem;
  error.textContent = problem;
  if (problem) return;

  settings = {
    origin,
    token,
    currency: $('currency').value,
    skipDomestic: $('skip-domestic').checked,
  };
  await chrome.storage.local.set({ settings });
  showResults();
}

async function onCompareModels() {
  const status = $('eval-status');
  const button = $('compare-models');
  button.disabled = true;
  try {
    const { ran, failed } = await runComparePass({
      apiKey: geminiKey,
      onProgress: (message) => {
        status.textContent = message;
      },
      onRow: () => refreshEvalTable({ preserveStatus: true }),
    });
    if (!ran && !failed) status.textContent = 'Nothing new to compare.';
    else if (failed) {
      status.textContent = `Compared ${ran} ok, ${failed} failed with 3.1 Flash-Lite. See errors below.`;
    } else {
      status.textContent = `Compared ${ran} ${ran === 1 ? 'city' : 'cities'} with 3.1 Flash-Lite.`;
    }
  } catch (error) {
    status.textContent = error.message || 'Compare failed.';
  } finally {
    await refreshEvalTable({ preserveStatus: true });
  }
}

async function onExportEval() {
  const rows = await loadEvalLog();
  const csv = exportEvalCsv(rows);
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const link = el('a');
  link.href = url;
  link.download = 'continent-fares-eval.csv';
  link.click();
  URL.revokeObjectURL(url);
  $('eval-status').textContent = 'CSV exported.';
}

async function onClearEval() {
  await clearEvalLog();
  itineraryCache.clear();
  $('eval-status').textContent = 'Eval log cleared.';
  await refreshEvalTable();
}

// ---------- startup ----------

async function loadJson(path) {
  const response = await fetch(chrome.runtime.getURL(path));
  return response.json();
}

async function init() {
  [places, countries, airlines, env] = await Promise.all([
    loadJson('data/places.json'),
    loadJson('data/countries.json'),
    loadJson('data/airlines.json'),
    loadEnv(),
  ]);
  geminiKey = env.GEMINI_API_KEY || '';

  originOptions = Object.entries(places)
    .filter(([, place]) => place[2])
    .map(([code, [name, countryCode]]) => ({
      code,
      name,
      country: countries[countryCode]?.[0] ?? countryCode,
      codeLower: code.toLowerCase(),
      nameLower: name.toLowerCase(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const stored = await chrome.storage.local.get(['settings', 'cache']);
  settings = stored.settings ?? null;
  if (settings && !settings.token && env.TRAVELPAYOUTS_TOKEN) {
    settings = { ...settings, token: env.TRAVELPAYOUTS_TOKEN };
  }
  cache = stored.cache ?? null;

  $('refresh').addEventListener('click', refresh);
  $('open-settings').addEventListener('click', showSettings);
  $('cancel-settings').addEventListener('click', showResults);
  $('origin-input').addEventListener('input', suggestOrigins);
  $('settings').addEventListener('submit', saveSettings);
  $('compare-models').addEventListener('click', onCompareModels);
  $('export-eval').addEventListener('click', onExportEval);
  $('clear-eval').addEventListener('click', onClearEval);
  $('close-itinerary').addEventListener('click', resetItinerarySlot);
  $('agent-run').addEventListener('click', onAgentRun);
  $('agent-back').addEventListener('click', leaveAgentView);

  if (settings) showResults();
  else showSettings();
}

init();
