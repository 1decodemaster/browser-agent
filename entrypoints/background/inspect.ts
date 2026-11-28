import { getSettings } from '@/shared/settings';
import { normalizeEndpoint } from '@/shared/endpoint';
import type { PageScanData, PageScanReport, SectionRating } from '@/shared/types';
import { streamChat, isLlmTimeout } from './llm';
import { acquireKeepalive, releaseKeepalive } from './keepalive';

const SYSTEM_PROMPT = `You are "Page Scan", a web-intelligence module inside a browser assistant. You receive a JSON snapshot of the currently open page, collected from the live DOM: script URLs, a bounded excerpt of inline JavaScript, static risk-pattern counts, framework signals, cookie names, storage keys (localStorage/sessionStorage/IndexedDB), service worker scopes, WebSocket URLs, and meta/head hints.

Respond with ONLY a JSON object - no markdown fences, no commentary - exactly matching this schema:

{
  "tech":     { "rating": "good"|"neutral"|"bad"|"unknown", "short": "<1-3 words>", "details": "<2-5 sentences of markdown>" },
  "security": { "rating": "good"|"neutral"|"bad"|"unknown", "short": "<1-3 words>", "details": "<2-5 sentences of markdown>" },
  "storage":  { "rating": "good"|"neutral"|"bad"|"unknown", "short": "<1-3 words>", "details": "<2-5 sentences of markdown>" },
  "summary":  "<<=60 words, plain language: what this page is, how it is likely built, top 1-3 things a privacy/security-aware user should know>"
}

Section guidance:
- tech: likely frontend framework(s), CMS/platform, inferred backend/server technology (PHP/WordPress, ASP.NET ViewState, Rails, Django, Next/Nuxt SSR vs static...). Ground every claim in a concrete signal (script URL, hidden field, generator meta). "short" names the stack (e.g. "WordPress/PHP", "Next.js SPA").
- security: mixed/insecure subresources on HTTPS pages, dangerous inline patterns (eval, new Function, document.write, innerHTML writes), inline event handler density, tracker/ad script hosts, WebSocket endpoints, unknown cookie flags. "short" is the verdict (e.g. "No red flags", "Risky inline JS"). Rate "bad" only for concrete risks in the snapshot.
- storage: what persistent media the page uses (cookies, localStorage/sessionStorage keys, IndexedDB, service workers), grouped by apparent purpose (auth/session, analytics, cache). Flag likely cross-site trackers. "short" quantifies (e.g. "8 cookies, 2 trackers").
- rating: "good" = clean/standard, "neutral" = nothing notable either way or mixed, "bad" = concrete concerns, "unknown" = insufficient data.

Rules:
- Base every statement ONLY on the snapshot. Never invent URLs, cookie names, or versions not present in it.
- Excerpts are truncated; note when a conclusion is limited by truncation.
- Quote actual script domains, cookie names, and storage keys from the snapshot in "details".
- Distinguish facts from inference ("likely", "possible").`;

export async function analyzePage(data: PageScanData): Promise<PageScanReport> {
  const settings = await getSettings();
  if (!settings.endpointUrl) {
    throw new Error('No LLM endpoint configured - set it in Settings.');
  }
  const base = normalizeEndpoint(settings.endpointUrl);

  const messages = [
    { role: 'system' as const, content: SYSTEM_PROMPT },
    { role: 'user' as const, content: JSON.stringify(data) },
  ];

  acquireKeepalive();
  try {
    const result = await streamChat({
      base,
      apiKey: settings.apiKey,
      model: settings.model,
      messages,
      firstTokenTimeoutMs: 60_000,
      totalTimeoutMs: 180_000,
    });
    if (!result.trim()) throw new Error('Model returned an empty analysis.');
    return parseReport(result);
  } catch (error) {
    if (isLlmTimeout(error)) {
      throw new Error('Analysis timed out - the model took too long to respond.');
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    releaseKeepalive();
  }
}

export function parseReport(raw: string): PageScanReport {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error(`Model did not return JSON: ${raw.slice(0, 160)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    throw new Error(`Model returned unparseable JSON: ${raw.slice(0, 160)}`);
  }
  const report = parsed as Partial<PageScanReport>;
  for (const section of ['tech', 'security', 'storage'] as const) {
    const verdict = report[section];
    if (
      !verdict ||
      typeof verdict !== 'object' ||
      typeof verdict.short !== 'string' ||
      typeof verdict.details !== 'string'
    ) {
      throw new Error(`Model JSON missing "${section}" section: ${raw.slice(0, 160)}`);
    }
    if (!isRating(verdict.rating)) {
      verdict.rating = 'unknown';
    }
  }
  return {
    tech: report.tech!,
    security: report.security!,
    storage: report.storage!,
    summary: typeof report.summary === 'string' ? report.summary : '',
  };
}

function isRating(value: unknown): value is SectionRating {
  return value === 'good' || value === 'neutral' || value === 'bad' || value === 'unknown';
}
