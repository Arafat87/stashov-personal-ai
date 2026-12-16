'use strict';

const tabs = [...document.querySelectorAll('[data-demo-tab]')];
const panels = [...document.querySelectorAll('[data-demo-panel]')];

function activateTab(name, focus = false) {
  tabs.forEach((tab) => {
    const active = tab.dataset.demoTab === name;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    if (active && focus) tab.focus();
  });
  panels.forEach((panel) => {
    panel.hidden = panel.dataset.demoPanel !== name;
  });
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => activateTab(tab.dataset.demoTab));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    let next = index;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    activateTab(tabs[next].dataset.demoTab, true);
  });
});

const search = document.querySelector('#demoSearch');
const sampleCards = [...document.querySelectorAll('#sampleGrid article')];
const empty = document.querySelector('#demoEmpty');
if (search) {
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    sampleCards.forEach((card) => {
      const haystack = `${card.textContent} ${card.dataset.search || ''}`.toLowerCase();
      const show = !query || query.split(/\s+/).every((word) => haystack.includes(word));
      card.hidden = !show;
      if (show) visible += 1;
    });
    if (empty) empty.hidden = visible !== 0;
  });
}

const gateForm = document.querySelector('#gateForm');
const gateItem = document.querySelector('#gateItem');
const gatePrice = document.querySelector('#gatePrice');
const gateDays = document.querySelector('#gateDays');
const gateOwned = document.querySelector('#gateOwned');
const gateCheaper = document.querySelector('#gateCheaper');

function money(value) {
  return `$${Number(value).toLocaleString('en-US')}`;
}

function updateGateOutputs() {
  const priceOut = document.querySelector('#gatePriceOut');
  const daysOut = document.querySelector('#gateDaysOut');
  if (priceOut && gatePrice) priceOut.textContent = money(gatePrice.value);
  if (daysOut && gateDays) daysOut.textContent = `${gateDays.value} day${gateDays.value === '1' ? '' : 's'}`;
}

function runGate(event) {
  if (event) event.preventDefault();
  if (!gateItem || !gatePrice || !gateDays) return;
  const item = gateItem.value.trim() || 'This item';
  const price = Number(gatePrice.value);
  const days = Number(gateDays.value);
  const remaining = Math.max(0, 14 - days);
  const reasons = [];
  if (remaining > 0) reasons.push(`${remaining} day${remaining === 1 ? '' : 's'} remain in the 14-day cooling-off period.`);
  else reasons.push('The 14-day cooling-off period has cleared.');
  if (gateOwned && gateOwned.checked) reasons.push('Owned-inventory overlap detected: compare against what you already have before buying.');
  if (gateCheaper && gateCheaper.checked) reasons.push('A saved source may beat the current price; Stashov would surface it before checkout.');
  if (price >= 300) reasons.push('Higher-price purchases get extra scrutiny against the monthly fun-money ledger.');
  if (!gateOwned?.checked && !gateCheaper?.checked && price < 300) reasons.push('No duplicate, owned-overlap, or cheaper-source warning in this sample.');

  const status = document.querySelector('#gateStatus');
  const title = document.querySelector('#gateTitle');
  const message = document.querySelector('#gateMessage');
  const list = document.querySelector('#gateReasons');
  const ready = remaining === 0 && !(gateOwned && gateOwned.checked);
  if (status) {
    status.textContent = ready ? 'READY TO DECIDE' : 'COOLING';
    status.classList.toggle('ready', ready);
  }
  if (title) title.textContent = ready ? `${item} can be decided` : `Wait ${remaining || 14} more day${(remaining || 14) === 1 ? '' : 's'}`;
  if (message) {
    message.textContent = ready
      ? `${item} at ${money(price)} has cleared the sample gate. Buy, skip, or snooze with the context visible.`
      : `${item} at ${money(price)} stays in the sample Gate while Stashov checks context and price sources.`;
  }
  if (list) {
    list.replaceChildren(...reasons.map((reason) => {
      const li = document.createElement('li');
      li.textContent = reason;
      return li;
    }));
  }
}

[gatePrice, gateDays].forEach((input) => input?.addEventListener('input', () => {
  updateGateOutputs();
  runGate();
}));
[gateItem, gateOwned, gateCheaper].forEach((input) => input?.addEventListener('input', runGate));
gateForm?.addEventListener('submit', runGate);
updateGateOutputs();
runGate();

const routineToggle = document.querySelector('#routineConflictToggle');
const routineAcidStep = document.querySelector('#routineAcidStep');
const routineAlert = document.querySelector('#routineAlert');
function updateRoutine() {
  if (!routineToggle || !routineAlert) return;
  const conflict = routineToggle.checked;
  routineAcidStep?.classList.toggle('is-muted', !conflict);
  routineAlert.classList.toggle('is-clear', !conflict);
  routineAlert.textContent = conflict
    ? 'Conflict: keep the exfoliating acid and adapalene in separate windows.'
    : 'No conflict detected. The acid step is removed from the evening window.';
}
routineToggle?.addEventListener('change', updateRoutine);
updateRoutine();

const routerData = {
  extract: {
    tier: 'Fast extraction',
    model: 'Nemotron Nano',
    why: 'Small structured tasks should be fast and inexpensive: classify, tag, and extract fields without invoking a frontier-sized model.',
    input: 'URL + page metadata',
    output: 'Category, tags, price schema',
    tradeoff: 'Latency and cost matter more than deep reasoning here.',
  },
  synthesize: {
    tier: 'Agentic synthesis',
    model: 'Nemotron Super',
    why: 'Routine building needs structured generation and product matching, but not a full-vault reasoning pass.',
    input: 'Pasted routine text',
    output: 'AM/PM steps + guardrails',
    tradeoff: 'A mid-tier model balances quality, speed, and cost.',
  },
  reason: {
    tier: 'Deep reasoning',
    model: 'Nemotron Ultra',
    why: 'Full-vault audits send the complete digest, not just counts, so the model can find cross-cluster conflicts and buying patterns.',
    input: 'Full vault digest',
    output: 'Audit + decision guidance',
    tradeoff: 'Reserved for rare, high-context work where depth matters.',
  },
  remember: {
    tier: 'Semantic memory',
    model: 'Qwen3 Embeddings',
    why: 'Embeddings turn bookmarks, wishes, inventory, and protocols into searchable meaning instead of folder labels.',
    input: 'Titles, notes, constraints',
    output: 'Nearest memories + cross-links',
    tradeoff: 'Retrieval first; generation only when synthesis is needed.',
  },
};
const routerTask = document.querySelector('#routerTask');
function updateRouter() {
  if (!routerTask) return;
  const data = routerData[routerTask.value] || routerData.extract;
  const fields = {
    '#routerTier': data.tier,
    '#routerModel': data.model,
    '#routerWhy': data.why,
    '#routerInput': data.input,
    '#routerOutput': data.output,
    '#routerTradeoff': data.tradeoff,
  };
  Object.entries(fields).forEach(([selector, value]) => {
    const el = document.querySelector(selector);
    if (el) el.textContent = value;
  });
}
routerTask?.addEventListener('change', updateRouter);
updateRouter();
