const API_URL = 'https://api.travelpayouts.com/aviasales/v3/prices_for_dates';
const BOOKING_SITE = 'https://www.aviasales.com';
const MONTHS_AHEAD = 6;
const FARES_PER_CONTINENT = 5;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const CONTINENTS = {
  AS: 'Asia',
  EU: 'Europe',
  AF: 'Africa',
  NA: 'North America',
  SA: 'South America',
  OC: 'Oceania',
};

const $ = (id) => document.getElementById(id);

let places = {}; // code -> [city name, country code, pickable as origin]
let countries = {}; // code -> [country name, continent code]
let airlines = {}; // code -> airline name
let originOptions = [];
let settings = null;
let cache = null;
let pickedOrigin = null;
let loading = false;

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
  // e.g. 31 Aug + 6 months would roll over into March; clamp to the end of February.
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

// ---------- fare loading ----------

async function fetchMonth(month) {
  const params = new URLSearchParams({
    origin: settings.origin,
    departure_at: month,
    one_way: 'true',
    unique: 'true', // one (cheapest) ticket per destination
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
  const cheapest = new Map(); // destination code -> cheapest fare in the window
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
    row.title = 'Open this search on Aviasales';
  }
  const details = [formatDay(fare.day), formatStops(fare.transfers), airlines[fare.airline] || fare.airline];
  row.append(
    el('span', 'fare-place', `${fare.city}, ${fare.country}`),
    el('span', 'fare-price', formatPrice(fare.price, currency)),
    el('span', 'fare-details', details.filter(Boolean).join(' · ')),
  );
  return row;
}

function renderResults() {
  const container = $('continents');
  container.replaceChildren();
  $('footnote').textContent = '';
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
    `Updated ${formatAge(cache.fetchedAt)}.`,
  ];
  if (cache.failedMonths) {
    notes.push(`${cache.failedMonths} of ${cache.totalMonths} months could not be loaded, so some fares may be missing.`);
  }
  if (unplaced) {
    notes.push(`${unplaced} destination${unplaced === 1 ? '' : 's'} could not be matched to a continent and ${unplaced === 1 ? 'was' : 'were'} left out.`);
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

// ---------- settings view ----------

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
  const token = $('token').value.trim();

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

// ---------- startup ----------

async function loadJson(path) {
  const response = await fetch(chrome.runtime.getURL(path));
  return response.json();
}

async function init() {
  [places, countries, airlines] = await Promise.all([
    loadJson('data/places.json'),
    loadJson('data/countries.json'),
    loadJson('data/airlines.json'),
  ]);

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
  cache = stored.cache ?? null;

  $('refresh').addEventListener('click', refresh);
  $('open-settings').addEventListener('click', showSettings);
  $('cancel-settings').addEventListener('click', showResults);
  $('origin-input').addEventListener('input', suggestOrigins);
  $('settings').addEventListener('submit', saveSettings);

  if (settings) showResults();
  else showSettings();
}

init();
