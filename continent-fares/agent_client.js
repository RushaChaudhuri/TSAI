/** Calls the local Python agent server and streams its steps (one JSON object per line). */

export const AGENT_URL = 'http://localhost:8000';

export async function runAgentPlan({ body, onStep, signal }) {
  let response;
  try {
    response = await fetch(`${AGENT_URL}/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error('Agent server is not running. In continent-fares/agent run: uvicorn server:app --port 8000');
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Agent server error (HTTP ${response.status}): ${detail.slice(0, 300)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onStep(JSON.parse(line));
    }
  }
  if (buffer.trim()) onStep(JSON.parse(buffer));
}
