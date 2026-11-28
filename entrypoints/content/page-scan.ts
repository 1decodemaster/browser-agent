import type { PageScanData } from '@/shared/types';

const INLINE_CAP = 14000;
const HEAD_CAP = 3500;
const SRC_CAP = 70;
const ELEMENT_CAP = 5000;

const RISKY_PATTERNS: Record<string, RegExp> = {
  eval: /\beval\s*\(/g,
  'new Function': /\bnew\s+Function\s*\(/g,
  'document.write': /document\.write(?:ln)?\s*\(/g,
  'innerHTML assignment': /\.innerHTML\s*=/g,
  'base64 decode (atob)': /\batob\s*\(/g,
  postMessage: /\.postMessage\s*\(/g,
  WebAssembly: /\bWebAssembly\b/g,
  'cookie writes': /document\.cookie\s*=/g,
  'crypto mining keywords': /coinhive|cryptoloot|coin-?imp\b/i,
};

export async function collectPageScan(): Promise<PageScanData> {
  const scripts = Array.from(document.querySelectorAll('script'));
  const srcSet = new Set<string>();
  const inlineParts: string[] = [];
  let inlineTotal = 0;
  let inlineCount = 0;

  for (const script of scripts) {
    if (script.src) {
      if (srcSet.size < SRC_CAP) srcSet.add(script.src);
      continue;
    }
    const text = script.textContent ?? '';
    if (!text.trim()) continue;
    inlineCount += 1;
    if (inlineTotal < INLINE_CAP) {
      const slice = text.slice(0, INLINE_CAP - inlineTotal);
      inlineParts.push(slice);
      inlineTotal += slice.length;
    } else {
      inlineTotal += text.length;
    }
  }

  const inlineText = inlineParts.join('\n');
  const riskyPatterns: Record<string, number> = {};
  for (const [name, pattern] of Object.entries(RISKY_PATTERNS)) {
    const hits = inlineText.match(pattern);
    if (hits && hits.length > 0) riskyPatterns[name] = hits.length;
  }

  const webSocketUrls: string[] = [];
  const wsMatches = inlineText.match(/wss?:\/\/[^\s"'`)\\]}<]+/g) ?? [];
  for (const url of wsMatches) {
    if (!webSocketUrls.includes(url) && webSocketUrls.length < 12) webSocketUrls.push(url);
  }

  const insecureSubresources =
    location.protocol === 'https:'
      ? document.querySelectorAll(
          'img[src^="http://"], script[src^="http://"], iframe[src^="http://"], link[href^="http://"]',
        ).length
      : 0;

  let inlineEventHandlerCount = 0;
  const elements = document.querySelectorAll('*');
  const cap = Math.min(elements.length, ELEMENT_CAP);
  for (let i = 0; i < cap; i += 1) {
    for (const attr of elements[i]!.attributes) {
      if (attr.name.startsWith('on') && attr.value.trim()) inlineEventHandlerCount += 1;
    }
  }

  const generator =
    document.querySelector<HTMLMetaElement>('meta[name="generator"]')?.content?.trim() ?? '';

  const allSrcs = [...srcSet].join('\n');
  const headHtml = document.head.innerHTML.slice(0, HEAD_CAP);

  return {
    url: location.href.slice(0, 500),
    title: document.title,
    protocol: location.protocol,
    generator,
    frameworks: detectFrameworks(allSrcs, generator),
    scriptSrcs: [...srcSet],
    externalScriptCount: scripts.filter((s) => s.src).length,
    inlineScriptCount: inlineCount,
    inlineSnippet: inlineText,
    riskyPatterns,
    webSocketUrls,
    insecureSubresources,
    inlineEventHandlerCount,
    formCount: document.querySelectorAll('form').length,
    cookieNames: readCookieNames(),
    localStorageKeys: safeStorageKeys('localStorage'),
    sessionStorageKeys: safeStorageKeys('sessionStorage'),
    indexedDbNames: await readIdbNames(),
    serviceWorkerScopes: await readSwScopes(),
    headSnippet: headHtml,
  };
}

function detectFrameworks(allSrcs: string, generator: string): string[] {
  const found: string[] = [];
  const w = window as unknown as Record<string, unknown>;
  const has = (needle: string, haystack: string): boolean =>
    haystack.toLowerCase().includes(needle);

  if (w.React || document.querySelector('[data-reactroot], [data-react-helmet]')) found.push('React');
  if (document.getElementById('__NEXT_DATA__') || has('next/static', allSrcs)) found.push('Next.js');
  if (w.__NUXT__ || has('_nuxt', allSrcs)) found.push('Nuxt');
  if (w.Vue || document.querySelector('[data-v-app]')) found.push('Vue');
  if (w.ng || document.querySelector('[ng-version]')) found.push('Angular');
  if (w.Zone || w.ZoneJS) found.push('Zone.js');
  if (w.Alpine || has('alpinejs', allSrcs)) found.push('Alpine.js');
  if (w.jQuery || w.$ || has('jquery', allSrcs)) found.push('jQuery');
  if (document.querySelector('[hx-get], [hx-post], [hx-put], [hx-delete]')) found.push('htmx');
  if (has('wp-content', allSrcs) || /wordpress/i.test(generator)) found.push('WordPress');
  if (has('drupal', allSrcs)) found.push('Drupal');
  if (document.querySelector('meta[name="shopify-checkout-api-token"], link[href*="cdn.shopify"]'))
    found.push('Shopify');
  if (
    document.querySelector(
      'input[name="__VIEWSTATE"], input[name="__RequestVerificationToken"]',
    )
  )
    found.push('ASP.NET (WebForms/MVC)');
  if (document.querySelector('meta[name="csrf-token"][content]')) found.push('Laravel-ish CSRF token');
  if (has('svelte', allSrcs) || document.querySelector('[class*="svelte-"]')) found.push('Svelte');
  if (has('gatsby', allSrcs)) found.push('Gatsby');
  if (has('angular', allSrcs) && !found.includes('Angular')) found.push('Angular (script hint)');
  return found.slice(0, 15);
}

function readCookieNames(): string[] {
  try {
    return document.cookie
      .split(';')
      .map((pair) => pair.split('=')[0]?.trim())
      .filter((name): name is string => Boolean(name))
      .slice(0, 50);
  } catch {
    return [];
  }
}

function safeStorageKeys(kind: 'localStorage' | 'sessionStorage'): string[] {
  try {
    const store = window[kind];
    const keys: string[] = [];
    for (let i = 0; i < store.length && keys.length < 40; i += 1) {
      const key = store.key(i);
      if (key) keys.push(key);
    }
    return keys;
  } catch {
    return ['(blocked)'];
  }
}

async function readIdbNames(): Promise<string[]> {
  try {
    const databases = await indexedDB.databases();
    return databases.map((db) => db.name ?? '(unnamed)').slice(0, 30);
  } catch {
    return [];
  }
}

async function readSwScopes(): Promise<string[]> {
  try {
    if (!navigator.serviceWorker?.getRegistrations) return [];
    const registrations = await navigator.serviceWorker.getRegistrations();
    return registrations.map((reg) => new URL(reg.scope).pathname).slice(0, 10);
  } catch {
    return [];
  }
}
