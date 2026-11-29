import { rpc } from '@/shared/rpc';
import { getSettings } from '@/shared/settings';
import type { PageScanData, PageScanReport, PageSectionVerdict, SectionRating } from '@/shared/types';
import { collectPageScan } from './page-scan';
import { renderMarkdown } from './markdown';

type ScanStatus = 'idle' | 'running' | 'ready' | 'error';

const SCAN_SVG =
  '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="7" cy="7" r="4.2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.2 10.2 14 14" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

const REFRESH_SVG =
  '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const CHEVRON_SVG =
  '<svg class="ba-chevron" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const SECTION_TITLES: Record<'tech' | 'security' | 'storage', string> = {
  tech: 'Tech Stack',
  security: 'Security',
  storage: 'Storage',
};

export interface PageScanHandle {
  chip: HTMLElement;
  /** Latest report, or null if none generated yet. */
  getReport(): PageScanReport | null;
  /** Generates a report if none exists yet; resolves null if generation fails. */
  ensureReport(): Promise<PageScanReport | null>;
}

export interface PageScanOptions {
  /** Notified whenever the analysis popup opens or closes (bar visibility). */
  onPopupChange?: (open: boolean) => void;
}

export function mountPageScan(host: HTMLElement, options: PageScanOptions = {}): PageScanHandle {
  const chip = document.createElement('button');
  chip.className = 'ba-module-chip';
  chip.type = 'button';
  chip.title = 'LLM page intelligence: stack, security, storage';

  const dot = document.createElement('span');
  dot.className = 'ba-chip-dot ba-status-idle';
  const label = document.createElement('span');
  label.textContent = 'Page Scan';
  chip.append(dot, label);
  chip.insertAdjacentHTML('beforeend', CHEVRON_SVG);

  // Section tabs (populated after a scan when enabled in settings).
  const sectionChips = new Map<'tech' | 'security' | 'storage', HTMLButtonElement>();

  const popup = document.createElement('section');
  popup.className = 'ba-module-pop ba-hidden';
  popup.setAttribute('aria-label', 'Page Scan analysis');

  const head = document.createElement('div');
  head.className = 'ba-pop-head';
  const popTitle = document.createElement('span');
  popTitle.textContent = 'Page Scan';
  const reanalyze = document.createElement('button');
  reanalyze.className = 'ba-pop-reanalyze';
  reanalyze.type = 'button';
  reanalyze.title = 'Re-analyze this page';
  reanalyze.innerHTML = REFRESH_SVG;
  head.append(popTitle, reanalyze);

  const body = document.createElement('div');
  body.className = 'ba-pop-body';
  body.textContent = 'Not analyzed yet. Press Re-analyze or reload the page.';

  popup.append(head, body);

  let status: ScanStatus = 'idle';
  let report: PageScanReport | null = null;
  let autoTriggered = false;
  let barReports = false;
  let currentView: 'full' | 'tech' | 'security' | 'storage' = 'full';
  let currentAnchor: HTMLElement = chip;

  chip.addEventListener('click', () => {
    if (!popup.classList.contains('ba-hidden')) {
      closePopup();
      return;
    }
    openPopup('full', chip);
  });
  reanalyze.addEventListener('click', () => void runScan());

  host.append(chip, popup);

  void init();

  async function init(): Promise<void> {
    let settings;
    try {
      settings = await getSettings();
    } catch {
      return;
    }
    barReports = settings.insightsBarReports === true;
    if (settings.insightsAutoScan === false) return;
    if (document.readyState !== 'complete') {
      window.addEventListener('load', () => window.setTimeout(() => void autoScan(), 600), {
        once: true,
      });
    } else {
      window.setTimeout(() => void autoScan(), 600);
    }
  }

  function setStatus(next: ScanStatus): void {
    status = next;
    dot.className = `ba-chip-dot ba-status-${next}`;
    chip.title =
      next === 'running'
        ? 'Page Scan: analyzing this page…'
        : next === 'ready'
          ? 'Page Scan: analysis ready (click to view)'
          : next === 'error'
            ? 'Page Scan: last analysis failed (click to retry)'
            : 'LLM page intelligence: stack, security, storage';
  }

  function positionPopup(anchor: HTMLElement): void {
    const rect = anchor.getBoundingClientRect();
    popup.style.top = `${rect.bottom + 6}px`;
    popup.style.left = `${Math.max(10, Math.min(rect.left, window.innerWidth - 420))}px`;
  }

  function openPopup(view: 'full' | 'tech' | 'security' | 'storage', anchor: HTMLElement): void {
    renderView(view);
    positionPopup(anchor);
    popup.classList.remove('ba-hidden');
    chip.classList.toggle('ba-open', view === 'full');
    for (const [key, tab] of sectionChips) tab.classList.toggle('ba-open', key === view);
    options.onPopupChange?.(true);
  }

  function closePopup(): void {
    popup.classList.add('ba-hidden');
    chip.classList.remove('ba-open');
    for (const tab of sectionChips.values()) tab.classList.remove('ba-open');
    options.onPopupChange?.(false);
  }

  function renderView(view: 'full' | 'tech' | 'security' | 'storage'): void {
    body.classList.remove('ba-pop-loading');
    if (!report) {
      body.textContent =
        status === 'running'
          ? 'Collecting page snapshot, sending to the model…'
          : status === 'error'
            ? 'Last analysis failed. Press Re-analyze to try again.'
            : 'Not analyzed yet. Press Re-analyze or reload the page.';
      popTitle.textContent = 'Page Scan';
      return;
    }
    if (view === 'full') {
      popTitle.textContent = 'Page Scan';
      body.replaceChildren(renderFullReport());
    } else {
      popTitle.textContent = SECTION_TITLES[view];
      body.replaceChildren(renderSection(view, report[view]));
    }
  }

  function renderFullReport(): DocumentFragment {
    const fragment = document.createDocumentFragment();
    if (report!.summary) {
      const summary = document.createElement('div');
      summary.className = 'ba-scan-summary';
      summary.innerHTML = renderMarkdown(report!.summary);
      fragment.append(summary);
    }
    for (const key of ['tech', 'security', 'storage'] as const) {
      fragment.append(renderSection(key, report![key]));
    }
    return fragment;
  }

  function renderSection(key: 'tech' | 'security' | 'storage', verdict: PageSectionVerdict): HTMLElement {
    const block = document.createElement('div');
    block.className = 'ba-scan-section';
    const title = document.createElement('div');
    title.className = 'ba-scan-section-head';
    const name = document.createElement('span');
    name.className = 'ba-scan-section-name';
    name.textContent = SECTION_TITLES[key];
    const badge = document.createElement('span');
    badge.className = `ba-scan-badge ba-rating-${verdict.rating}`;
    badge.textContent = verdict.short;
    title.append(name, badge);
    const details = document.createElement('div');
    details.className = 'ba-scan-details';
    details.innerHTML = renderMarkdown(verdict.details);
    block.append(title, details);
    return block;
  }

  function renderBarTabs(): void {
    if (!barReports || !report) return;
    for (const key of ['tech', 'security', 'storage'] as const) {
      let tab = sectionChips.get(key);
      if (!tab) {
        tab = document.createElement('button');
        tab.className = 'ba-module-chip ba-section-chip';
        tab.type = 'button';
        const tabDot = document.createElement('span');
        tabDot.className = 'ba-chip-dot';
        const tabLabel = document.createElement('span');
        tab.append(tabDot, tabLabel);
        tab.addEventListener('click', () => {
          if (!popup.classList.contains('ba-hidden') && tab!.classList.contains('ba-open')) {
            closePopup();
            return;
          }
          openPopup(key, tab!);
        });
        host.insertBefore(tab, popup);
        sectionChips.set(key, tab);
      }
      const verdict = report[key];
      const tabDot = tab.querySelector('.ba-chip-dot') as HTMLElement;
      tabDot.className = `ba-chip-dot ba-rating-${verdict.rating}`;
      const tabLabel = tab.querySelector('span:not(.ba-chip-dot)') as HTMLElement;
      tabLabel.textContent = verdict.short || SECTION_TITLES[key];
      tab.title = `${SECTION_TITLES[key]}: ${verdict.rating} — click for details`;
    }
  }

  async function runScan(): Promise<void> {
    if (status === 'running') return;
    setStatus('running');
    renderView('full');
    try {
      const data: PageScanData = await collectPageScan();
      report = await rpc<PageScanReport>({ kind: 'inspect:page', data });
      setStatus('ready');
      renderBarTabs();
      if (!popup.classList.contains('ba-hidden')) {
        renderView(currentView);
        positionPopup(currentAnchor);
      }
    } catch (error) {
      body.classList.remove('ba-pop-loading');
      body.textContent = `Analysis failed: ${error instanceof Error ? error.message : String(error)}`;
      setStatus('error');
    }
  }

  async function autoScan(): Promise<void> {
    if (autoTriggered || status !== 'idle') return;
    autoTriggered = true;
    await runScan();
  }

  // Close popup on outside click. The UI is in a closed shadow root, so page
  // listeners see the shadow host as the target whenever the pointer hits our UI.
  const hostElement = (chip.getRootNode() as ShadowRoot).host;
  document.addEventListener('pointerdown', (event) => {
    if (popup.classList.contains('ba-hidden')) return;
    if (event.target === hostElement) return;
    closePopup();
  });

  window.addEventListener('scroll', () => {
    if (!popup.classList.contains('ba-hidden')) positionPopup(currentAnchor);
  });

  return {
    chip,
    getReport: () => report,
    ensureReport: async () => {
      if (report || status === 'running') {
        while (status === 'running') {
          await new Promise((resolve) => window.setTimeout(resolve, 200));
        }
        return report;
      }
      await runScan();
      return report;
    },
  };
}
