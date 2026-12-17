/** Load KEY=value pairs from the optional .env file in the extension folder. */

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export async function loadEnv() {
  let text = '';
  try {
    const response = await fetch(chrome.runtime.getURL('.env'), { cache: 'no-store' });
    if (response.ok) text = await response.text();
  } catch {
    // no .env file
  }

  const env = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const match = line.match(ENV_LINE);
    if (!match) continue;
    env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return env;
}
