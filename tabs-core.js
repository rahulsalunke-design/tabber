// Tabber shared logic, used by popup.html (stats, stalest tabs, quick actions)
// and dashboard.html (the full table). Each page calls initTabber() once; parts a
// page doesn't have (search, filters, the table, the stalest list) are skipped.

const $ = (sel) => document.querySelector(sel);

// Set by initTabber(). closeOnActivate: close this page after switching to a tab
// (the popup does; the dashboard stays open).
const options = { closeOnActivate: false };

// The extension's own pages (popup or dashboard opened as a tab) are not listed or counted.
const OWN_ORIGIN = chrome.runtime.getURL('');

const state = {
  tabs: [],
  windowCount: 0,
  dupeExtra: 0,
  query: '',
  sort: 'domain',
  colSort: null, // { key, dir } from a dashboard column header; null = default order
  filters: { dupes: false, audio: false, discarded: false, stale7: false, stale14: false },
  collapsed: new Set(),
  nodes: new Map(), // tabId -> DOM node count, filled in by Measure pages
};

let statusTimer = null;

// Undo buffer: the last close/archive batch ({ url, title } per tab). It is stored in
// chrome.storage.local as "undoBuffer" with a savedAt timestamp, so it survives the
// popup closing; Undo is offered while the batch is under 2 minutes old.
const UNDO_MS = 2 * 60 * 1000;
const undo = { items: [], timer: null };

// Duplicate key: the full URL (including search and hash) with only a trailing
// slash removed. The hash is kept so hash-routed apps (e.g. Gmail) aren't flagged.
function normalizeUrl(url) {
  return url ? url.replace(/\/$/, '') : '';
}

// Website categories. Each rule lists fragments matched against "hostname/path";
// the first rule that matches wins, so specific hosts come before general ones.
// Anything unmatched falls back to the subdomain hints in categoryOf(), then "Other".
const CATEGORY_RULES = [
  ['Work', ['docs.google.', 'sheets.google.', 'slides.google.', 'drive.google.', 'mail.google.',
    'calendar.google.', 'meet.google.', 'notion.', 'notion.so', 'figma.', 'slack.com', 'asana.',
    'linear.app', 'atlassian.', 'trello.', 'zoom.us', 'miro.', 'airtable.', 'monday.com',
    'outlook.', 'office.com', 'sharepoint.', 'teams.microsoft', 'dropbox.', 'basecamp.']],
  ['Dev', ['github.', 'gitlab.', 'bitbucket.', 'stackoverflow.', 'stackexchange.', 'npmjs.',
    'pypi.org', 'codepen.', 'codesandbox.', 'jsfiddle.', 'replit.', 'vercel.', 'netlify.',
    'railway.app', 'render.com', 'heroku.']],
  ['Docs', ['developer.', 'docs.', 'devdocs.', 'readthedocs.', 'documentation.', '/docs/']],
  ['AI', ['chatgpt.', 'openai.', 'claude.ai', 'anthropic.', 'gemini.google', 'perplexity.',
    'huggingface.', 'midjourney.', 'copilot.microsoft']],
  ['Social', ['twitter.com', 'x.com', 'linkedin.', 'reddit.', 'facebook.', 'instagram.',
    'threads.', 'mastodon.', 'bsky.app', 'discord.', 'web.whatsapp', 'quora.', 'pinterest.']],
  ['Media', ['youtube.', 'youtu.be', 'netflix.', 'spotify.', 'twitch.', 'vimeo.', 'soundcloud.',
    'primevideo.', 'hotstar.', 'music.apple', 'podcasts.', 'jiocinema.']],
  ['News', ['news.ycombinator', 'nytimes.', 'bbc.co', 'bbc.com', 'theguardian.', 'reuters.',
    'techcrunch.', 'theverge.', 'arstechnica.', 'wired.', 'bloomberg.', 'medium.com',
    'substack.', 'economictimes.', 'ndtv.', 'hindustantimes.', 'indianexpress.']],
  ['Reference', ['wikipedia.', 'wikimedia.', 'archive.org', 'scholar.google', 'arxiv.',
    'dictionary.', 'merriam-webster.', 'coursera.', 'udemy.']],
  ['Shopping', ['amazon.', 'flipkart.', 'ebay.', 'etsy.', 'myntra.', 'ajio.', 'aliexpress.',
    'walmart.', 'bestbuy.', 'ikea.', 'swiggy.', 'zomato.']],
  ['Finance', ['paypal.', 'stripe.com', 'zerodha.', 'groww.', 'coinbase.', 'robinhood.',
    'hdfcbank.', 'icicibank.', 'onlinesbi.', 'axisbank.', 'moneycontrol.']],
  ['Search', ['google.com/search', 'bing.com/search', 'duckduckgo.', 'search.brave.',
    'maps.google', 'google.co']],
];

// A rough category for a tab: browser pages and local dev servers first, then the
// rules above, then a guess from the subdomain.
function categoryOf(url) {
  if (!url) return 'Other';
  if (/^(chrome|edge|brave|about|chrome-extension|moz-extension|file):/.test(url)) return 'Browser';
  let host = '';
  let path = '';
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    path = u.pathname.toLowerCase();
  } catch {
    return 'Other';
  }
  if (host === 'localhost' || host === '127.0.0.1' || /\.(local|test|localhost)$/.test(host)) return 'Dev';
  const subject = host + path;
  for (const [category, fragments] of CATEGORY_RULES) {
    if (fragments.some((f) => subject.includes(f))) return category;
  }
  if (host.startsWith('mail.') || host.startsWith('app.')) return 'Work';
  if (host.startsWith('news.') || host.startsWith('blog.')) return 'News';
  return 'Other';
}

function domainOf(url) {
  try {
    const u = new URL(url);
    return u.hostname || u.protocol.replace(/:$/, '') || 'other';
  } catch {
    return 'other';
  }
}

const DAY_MS = 86400000;

// Whole days since the tab was last touched, or null if unknown.
function daysUntouched(t) {
  return t._touched ? Math.floor(Math.max(0, Date.now() - t._touched) / DAY_MS) : null;
}

// Chrome gives extensions no per-tab memory figure. The one knowable thing is that a
// discarded ("sleeping") tab has had its memory freed and reloads when you open it.
// That's the exception, so it's a badge; every other tab is loaded and holding memory.
const isSleeping = (t) => !!t.discarded;

// "10d", "<1d" or "unknown" for the Untouched column.
function untouchedShort(t) {
  const d = daysUntouched(t);
  if (d === null) return 'unknown';
  return d < 1 ? '<1d' : `${d}d`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function showStatus(msg) {
  $('#status').textContent = msg;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { $('#status').textContent = ''; }, 4000);
}

function clearUndo() {
  clearTimeout(undo.timer);
  undo.items = [];
  $('#undo').hidden = true;
  chrome.storage.local.remove('undoBuffer');
}

function showUndo(remainingMs) {
  clearTimeout(undo.timer);
  undo.timer = setTimeout(clearUndo, remainingMs);
  const btn = $('#undo');
  btn.textContent = `Undo (${undo.items.length})`;
  btn.hidden = false;
}

// Replace the buffer with the tabs that were actually closed and offer Undo for 2 minutes.
function pushUndo(closedTabs) {
  if (!closedTabs.length) return;
  undo.items = closedTabs.map((t) => ({ url: t._url, title: t.title || '' }));
  chrome.storage.local.set({ undoBuffer: { items: undo.items, savedAt: Date.now() } });
  showUndo(UNDO_MS);
}

// On popup open, bring back the last batch if it is still under 2 minutes old.
async function restoreUndo() {
  const { undoBuffer } = await chrome.storage.local.get('undoBuffer');
  if (!undoBuffer?.items?.length) return;
  const remaining = undoBuffer.savedAt + UNDO_MS - Date.now();
  if (remaining <= 0) return;
  undo.items = undoBuffer.items;
  showUndo(remaining);
}

async function runUndo() {
  const items = undo.items;
  clearUndo();
  let reopened = 0;
  for (const item of items) {
    if (!item.url) continue;
    try {
      await chrome.tabs.create({ url: item.url, active: false });
      reopened += 1;
    } catch {
      // Counted as a failure below.
    }
  }
  const failed = items.length - reopened;
  showStatus(`Reopened ${plural(reopened, 'tab')}${failed ? `; ${failed} could not be reopened` : ''}`);
  await load();
}

// Close the given tabs (skipping any already gone), reload, and feed the undo buffer
// with the ones that are really gone. Returns the closed tabs.
async function closeTabs(victims) {
  const live = new Set(state.tabs.map((t) => t.id));
  const targets = victims.filter((t) => live.has(t.id));
  if (!targets.length) return [];
  try {
    await chrome.tabs.remove(targets.map((t) => t.id));
  } catch {
    // Some may have closed anyway; checked below.
  }
  await load();
  const still = new Set(state.tabs.map((t) => t.id));
  const closed = targets.filter((t) => !still.has(t.id));
  pushUndo(closed);
  return closed;
}

let archiveFolder = null;

// Find (or create, under Other Bookmarks) the "Tabber" bookmarks folder.
async function archiveFolderId() {
  if (archiveFolder) return archiveFolder;
  const hits = await chrome.bookmarks.search({ title: 'Tabber' });
  const folder = hits.find((n) => !n.url);
  archiveFolder = folder ? folder.id : (await chrome.bookmarks.create({ title: 'Tabber' })).id;
  return archiveFolder;
}

// Bookmark each tab into the Tabber folder, then close ONLY the ones whose
// bookmark write succeeded. A failed bookmark leaves its tab open.
async function archiveTabs(victims) {
  let folderId;
  try {
    folderId = await archiveFolderId();
  } catch {
    showStatus('Could not open the "Tabber" bookmarks folder. Nothing was closed.');
    return;
  }
  const saved = [];
  for (const t of victims) {
    if (!t._url) continue; // An empty url would create a folder, not a bookmark.
    try {
      await chrome.bookmarks.create({ parentId: folderId, title: t.title || t._url, url: t._url });
      saved.push(t);
    } catch {
      // Not bookmarked, so not closed.
    }
  }
  const closed = await closeTabs(saved);
  const notSaved = victims.length - saved.length;
  const notClosed = saved.length - closed.length;
  let msg = `Archived ${plural(closed.length, 'tab')}`;
  if (notSaved) msg += `; ${notSaved} could not be bookmarked and ${notSaved === 1 ? 'was' : 'were'} left open`;
  if (notClosed) msg += `; ${notClosed} bookmarked but could not be closed`;
  showStatus(msg);
}

// Discard tabs (frees memory, keeps the tab). Returns how many were discarded.
async function discardTabs(tabs) {
  let discarded = 0;
  for (const t of tabs) {
    try {
      if (await chrome.tabs.discard(t.id)) discarded += 1;
    } catch {
      // Counted as a failure by the caller.
    }
  }
  await load();
  return discarded;
}

// Every bookmarked URL, keyed the same way as tabs (trailing slash removed).
async function bookmarkedUrls() {
  const urls = new Set();
  const walk = (nodes) => {
    for (const n of nodes) {
      if (n.url) urls.add(normalizeUrl(n.url));
      if (n.children) walk(n.children);
    }
  };
  try {
    walk(await chrome.bookmarks.getTree());
  } catch {
    // No SAVED badges if the tree can't be read.
  }
  return urls;
}

async function load() {
  const [allTabs, { tabLog = {} }, saved] = await Promise.all([
    chrome.tabs.query({}),
    chrome.storage.local.get('tabLog'),
    bookmarkedUrls(),
  ]);
  const tabs = allTabs.filter((t) => !(t.url || t.pendingUrl || '').startsWith(OWN_ORIGIN));
  for (const t of tabs) {
    t._url = t.url || t.pendingUrl || '';
    t._key = normalizeUrl(t._url);
    t._domain = domainOf(t._url);
    t._category = categoryOf(t._url);
    t._touched = tabLog[t.id]?.lastActivated ?? t.lastAccessed ?? null;
    t._saved = saved.has(t._key);
  }
  state.tabs = tabs;
  state.windowCount = new Set(tabs.map((t) => t.windowId)).size;
  analyze();
  render();
}

// Mark duplicate tabs and count how many are redundant (set size minus one each).
function analyze() {
  const counts = new Map();
  for (const t of state.tabs) {
    if (t._key) counts.set(t._key, (counts.get(t._key) || 0) + 1);
  }
  let extra = 0;
  for (const n of counts.values()) extra += n - 1;
  for (const t of state.tabs) t._dupe = (counts.get(t._key) || 0) > 1;
  state.dupeExtra = extra;
}

function matches(t, q) {
  const f = state.filters;
  if (f.dupes && !t._dupe) return false;
  if (f.audio && !t.audible) return false;
  if (f.discarded && !t.discarded) return false;
  if (f.stale7 && !(daysUntouched(t) >= 7)) return false;
  if (f.stale14 && !(daysUntouched(t) >= 14)) return false;
  if (!q) return true;
  return (t.title || '').toLowerCase().includes(q) || t._url.toLowerCase().includes(q);
}

// Column sorts for the dashboard table. Untouched compares by days untouched
// (dir 1 = fewest days first); tabs with unknown staleness always sort last.
const COLUMN_SORTS = {
  title: (a, b) => (a.title || a._url).localeCompare(b.title || b._url),
  domain: (a, b) => a._domain.localeCompare(b._domain),
  category: (a, b) => a._category.localeCompare(b._category) || a._domain.localeCompare(b._domain),
  badges: (a, b) => badgeLabels(a).join(' ').localeCompare(badgeLabels(b).join(' ')),
  untouched: (a, b) => b._touched - a._touched,
  // Heaviest pages first; unmeasured tabs sort last.
  nodes: (a, b) => (state.nodes.get(b.id) ?? -1) - (state.nodes.get(a.id) ?? -1),
};

function sortByColumn(items) {
  const { key, dir } = state.colSort;
  items.sort((a, b) => {
    // Unknown values sort last whichever way the column is pointing.
    if (key === 'untouched' && (a._touched == null || b._touched == null)) {
      return (a._touched == null) - (b._touched == null);
    }
    if (key === 'nodes') {
      const [na, nb] = [state.nodes.get(a.id), state.nodes.get(b.id)];
      if (na === undefined || nb === undefined) return (na === undefined) - (nb === undefined);
    }
    return dir * COLUMN_SORTS[key](a, b);
  });
}

// "Label (N)" when there is something to act on; plain label and disabled at zero.
function setBulkButton(sel, label, count) {
  const btn = $(sel);
  if (!btn) return;
  btn.textContent = count ? `${label} (${count})` : label;
  btn.disabled = count === 0;
}

// Popup: up to 3 stalest tabs (7+ days untouched), or the 3 oldest if none are stale.
// Tabs with unknown staleness are left out.
function renderStalest() {
  const section = $('#stalest');
  if (!section) return;
  const known = state.tabs
    .filter((t) => t._touched != null)
    .sort((a, b) => a._touched - b._touched);
  const stale = known.filter((t) => daysUntouched(t) >= 7);
  const picks = (stale.length ? stale : known).slice(0, 3);

  section.hidden = picks.length === 0;
  section.querySelector('.mini-heading').textContent = stale.length
    ? 'Stalest tabs'
    : 'Nothing is 7+ days stale. Oldest tabs:';
  const ul = section.querySelector('.mini-list');
  ul.replaceChildren();
  for (const t of picks) {
    const p = rowParts(t);
    const li = el('li', 'mini-row');
    bindActivate(li, p.activate);
    li.title = t._url;
    li.append(p.icon, p.title, el('span', 'age', untouchedShort(t)), p.close);
    ul.append(li);
  }
}

function render() {
  const staleCount = state.tabs.filter((t) => daysUntouched(t) >= 7).length;
  $('#stats').textContent =
    `${plural(state.tabs.length, 'tab')} · ${plural(state.windowCount, 'window')} · ${plural(state.dupeExtra, 'duplicate')} · ${staleCount} stale`;
  setBulkButton('#close-dupes', 'Close all duplicates', state.dupeExtra);
  setBulkButton('#discard-stale', 'Discard all stale', discardableStale().length);
  setBulkButton('#archive-stale', 'Archive all stale', staleCount);
  renderStalest();

  // The popup has no full tab list; it stops here.
  const list = $('#list');
  if (!list) return;

  const q = state.query.trim().toLowerCase();
  const visible = state.tabs.filter((t) => matches(t, q));

  list.replaceChildren();
  if (!visible.length) {
    list.append(el('div', 'empty', 'No tabs match.'));
    return;
  }

  // Build ordered sections: [group label, items] per group, or a single [null, items].
  let sections;
  if (state.sort === 'staleness') {
    // Flat list, most stale first; tabs with unknown staleness go last.
    if (state.colSort) {
      sortByColumn(visible);
    } else {
      const key = (t) => t._touched ?? Number.MAX_SAFE_INTEGER;
      visible.sort((a, b) => key(a) - key(b));
    }
    sections = [[null, visible]];
  } else {
    // Group by domain or by website category, whichever the sort toggle selects.
    const groupKey = state.sort === 'category' ? (t) => t._category : (t) => t._domain;
    const groups = new Map();
    for (const t of visible) {
      const key = groupKey(t);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    }
    // Sorting by the column the groups use orders the groups by name; other columns
    // sort the rows inside each group.
    const byName = state.colSort?.key === state.sort;
    sections = [...groups].sort((a, b) => (byName
      ? state.colSort.dir * a[0].localeCompare(b[0])
      : b[1].length - a[1].length || a[0].localeCompare(b[0])));
    for (const [, items] of sections) {
      if (state.colSort && !byName) sortByColumn(items);
      else items.sort((a, b) => (a.lastAccessed || 0) - (b.lastAccessed || 0));
    }
  }

  renderTable(list, sections);
}

// Collapse state is kept per grouping, so a domain and a category sharing a name
// don't collapse together.
const collapseKey = (label) => `${state.sort}:${label}`;

function groupHeader(label, count, collapsed) {
  const header = el('button', 'group-header');
  header.type = 'button';
  header.setAttribute('aria-expanded', String(!collapsed));
  header.append(el('span', 'domain', label), el('span', 'count', String(count)));
  header.addEventListener('click', () => {
    const key = collapseKey(label);
    if (state.collapsed.has(key)) state.collapsed.delete(key);
    else state.collapsed.add(key);
    render();
  });
  return header;
}

// One table; in "By domain" each group gets a full-width, collapsible group row.
// The Nodes column only appears once Measure pages has filled some counts in;
// before that it would be a column of dashes.
function activeColumns() {
  return [
    { cls: 'c-icon', label: '' },
    { cls: 'c-title', label: 'Title', key: 'title' },
    { cls: 'c-domain', label: 'Domain', key: 'domain' },
    { cls: 'c-category', label: 'Category', key: 'category' },
    { cls: 'c-badges', label: 'Badges', key: 'badges' },
    ...(state.nodes.size ? [{
      cls: 'c-nodes',
      label: 'Nodes',
      key: 'nodes',
      info: [
        'One node is one item on the page: a single heading, a single image, a single button, '
          + 'or a box that holds other items inside it.',
        'A page is built by stacking them. A simple page uses a few hundred; a big web app runs to several thousand.',
        'Under 1,500 is light. 1,500 to 3,000 is getting heavy. Over 3,000 is heavy, and shown in red.',
        'More nodes means more for the browser to hold in memory and redraw, so a higher number is a heavier tab.',
      ],
    }] : []),
    { cls: 'c-untouched', label: 'Untouched', key: 'untouched' },
    { cls: 'c-actions', label: 'Actions' },
  ];
}

// An "i" next to a column header that explains the column on hover or keyboard focus.
// Clicking it must not sort the column, so the click is swallowed here.
let infoCount = 0;

function infoIcon(label, lines) {
  const wrap = el('span', 'info');
  const btn = el('button', 'info-btn', 'i');
  btn.type = 'button';
  btn.setAttribute('aria-label', `What does ${label} mean?`);
  const tip = el('span', 'tip');
  tip.id = `tip-${++infoCount}`;
  tip.setAttribute('role', 'tooltip');
  for (const line of lines) tip.append(el('span', 'tip-line', line));
  btn.setAttribute('aria-describedby', tip.id);
  btn.addEventListener('click', (e) => e.stopPropagation());
  wrap.append(btn, tip);
  return wrap;
}

function renderTable(list, sections) {
  const COLUMNS = activeColumns();
  const table = el('table', 'tab-table');
  const colgroup = el('colgroup');
  const headRow = el('tr');
  for (const c of COLUMNS) {
    colgroup.append(el('col', c.cls));
    const th = el('th', c.cls);
    th.scope = 'col';
    if (!c.key) {
      th.textContent = c.label;
    } else {
      const active = state.colSort?.key === c.key;
      if (active) th.setAttribute('aria-sort', state.colSort.dir === 1 ? 'ascending' : 'descending');
      const arrow = active ? (state.colSort.dir === 1 ? ' ↑' : ' ↓') : '';
      const btn = el('button', 'th-sort', c.label + arrow);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        // First click: A–Z, or most stale first for Untouched. Clicking again flips it.
        state.colSort = active
          ? { key: c.key, dir: -state.colSort.dir }
          : { key: c.key, dir: c.key === 'untouched' ? -1 : 1 };
        render();
      });
      th.append(btn);
      if (c.info) th.append(infoIcon(c.label, c.info));
    }
    headRow.append(th);
  }
  const thead = el('thead');
  thead.append(headRow);

  const tbody = el('tbody');
  for (const [label, items] of sections) {
    if (label !== null) {
      const collapsed = state.collapsed.has(collapseKey(label));
      const tr = el('tr', 'group-row');
      const td = el('td');
      td.colSpan = COLUMNS.length;
      td.append(groupHeader(label, items.length, collapsed));
      tr.append(td);
      tbody.append(tr);
      if (collapsed) continue;
    }
    for (const t of items) tbody.append(renderTableRow(t));
  }

  table.append(colgroup, thead, tbody);
  list.append(table);
}

function badgeLabels(t) {
  const labels = [];
  if (t.pinned) labels.push('PINNED');
  if (t.audible) labels.push('AUDIO');
  if (isSleeping(t)) labels.push('SLEEPING');
  if (t._dupe) labels.push('DUPE');
  if (t._saved) labels.push('SAVED');
  return labels;
}

// The pieces of a tab row (dashboard table and popup stalest list): cells,
// actions and click-to-switch.
function rowParts(t) {
  const icon = el('span', 'favicon');
  if (t.favIconUrl && !t.favIconUrl.startsWith('chrome://')) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = t.favIconUrl;
    img.addEventListener('error', () => img.remove());
    icon.append(img);
  }

  const badges = el('span', 'badges');
  for (const label of badgeLabels(t)) badges.append(el('span', 'badge', label));

  const close = el('button', 'close', '×');
  close.type = 'button';
  close.title = 'Close tab';
  close.setAttribute('aria-label', `Close ${t.title || t._url}`);
  close.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await chrome.tabs.remove(t.id);
    } catch {
      showStatus('Could not close that tab.');
      return;
    }
    state.tabs = state.tabs.filter((x) => x.id !== t.id);
    state.windowCount = new Set(state.tabs.map((x) => x.windowId)).size;
    analyze();
    render();
    pushUndo([t]);
  });

  // Hover actions. The active tab can't be discarded, so it gets no Discard button.
  const actions = el('span', 'row-actions');
  if (!t.discarded && !t.active) {
    const discard = el('button', 'row-btn', 'Discard');
    discard.type = 'button';
    discard.title = 'Free this tab\'s memory; the tab stays open';
    discard.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!(await discardTabs([t]))) showStatus('Could not discard that tab.');
    });
    actions.append(discard);
  }
  const archive = el('button', 'row-btn', 'Archive');
  archive.type = 'button';
  archive.title = 'Bookmark into "Tabber", then close';
  archive.addEventListener('click', (e) => {
    e.stopPropagation();
    archiveTabs([t]);
  });
  actions.append(archive);

  const activate = async () => {
    try {
      await chrome.tabs.update(t.id, { active: true });
      await chrome.windows.update(t.windowId, { focused: true });
      if (options.closeOnActivate) window.close();
    } catch {
      showStatus('That tab no longer exists.');
      load();
    }
  };

  return { icon, title: el('span', 'title', t.title || t._url || '(untitled)'), badges, actions, close, activate };
}

function bindActivate(node, activate) {
  node.tabIndex = 0;
  node.addEventListener('click', activate);
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === node) activate();
  });
}

// "12,480" once measured, or "—" for a tab that was skipped or could not be read.
function nodesCell(t, cell) {
  const n = state.nodes.get(t.id);
  if (n === undefined) return cell('c-nodes is-unmeasured', '—');
  return cell(n >= HEAVY_NODES ? 'c-nodes is-heavy' : 'c-nodes', n.toLocaleString());
}

function renderTableRow(t) {
  const p = rowParts(t);
  const tr = el('tr', 'trow');
  bindActivate(tr, p.activate);
  tr.title = t._url;
  const cell = (cls, ...kids) => {
    const td = el('td', cls);
    td.append(...kids);
    return td;
  };
  tr.append(
    cell('c-icon', p.icon),
    cell('c-title', p.title),
    cell('c-domain', t._domain),
    cell('c-category', t._category),
    cell('c-badges', p.badges),
    ...(state.nodes.size ? [nodesCell(t, cell)] : []),
    cell('c-untouched', untouchedShort(t)),
    cell('c-actions', p.actions, p.close),
  );
  return tr;
}

// Counting a page's DOM nodes means running a script inside it, which needs site
// access. That is an optional permission, asked for only when Measure is clicked.
// Sleeping tabs are skipped: measuring one would wake it and undo the memory saving.
const MEASURE_ORIGINS = { origins: ['http://*/*', 'https://*/*'] };
// Lighthouse warns about DOM size above 1,500 nodes and calls it an error above
// 3,000. We mark only the latter, so the highlight stays rare enough to mean something.
const HEAVY_NODES = 3000;
const MEASURE_AT_ONCE = 8;

// Runs inside the page, once per frame.
function countDomNodes() {
  return document.getElementsByTagName('*').length;
}

const measurable = (t) => /^https?:/i.test(t._url) && !isSleeping(t);

// Count a tab's nodes across all its frames, so embeds and ads are included.
async function nodesInTab(tabId) {
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: countDomNodes,
  });
  return frames.reduce((sum, f) => sum + (typeof f.result === 'number' ? f.result : 0), 0);
}

async function measurePages() {
  const targets = state.tabs.filter(measurable);
  if (!targets.length) {
    showStatus('No measurable pages: sleeping and browser pages are skipped.');
    return;
  }

  const btn = $('#measure-pages');
  btn.disabled = true;
  btn.textContent = 'Measuring…';
  let failed = 0;
  try {
    const queue = [...targets];
    const worker = async () => {
      while (queue.length) {
        const t = queue.shift();
        try {
          state.nodes.set(t.id, await nodesInTab(t.id));
        } catch {
          failed += 1; // chrome:// pages, the Web Store, PDFs and closed tabs land here
        }
      }
    };
    await Promise.all(Array.from({ length: MEASURE_AT_ONCE }, worker));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Measure pages';
  }

  const skipped = state.tabs.length - targets.length;
  const notes = [];
  if (failed) notes.push(`${failed} could not be read`);
  if (skipped) notes.push(`${plural(skipped, 'tab')} skipped (sleeping or browser pages)`);
  showStatus(`Measured ${plural(state.nodes.size, 'page')}${notes.length ? `; ${notes.join(', ')}` : ''}`);
  render();
}

// Asks for site access, then measures. Called straight from the click so the
// permission prompt counts as a user gesture; Chrome skips it if already granted.
function requestAndMeasure() {
  chrome.permissions.request(MEASURE_ORIGINS, (granted) => {
    if (granted) measurePages();
    else showStatus('Measuring needs permission to read the pages in your tabs.');
  });
}

// Keep the oldest tab (lowest tabId = opened earliest) in each duplicate set.
function planDuplicateClose() {
  const sets = new Map();
  for (const t of state.tabs) {
    if (!t._dupe) continue;
    if (!sets.has(t._key)) sets.set(t._key, []);
    sets.get(t._key).push(t);
  }
  const toClose = [];
  for (const set of sets.values()) {
    set.sort((a, b) => a.id - b.id);
    toClose.push(...set.slice(1));
  }
  return toClose;
}

const BULK_BUTTONS = ['#close-dupes', '#discard-stale', '#archive-stale'];

function hideConfirm() {
  const box = $('#confirm');
  if (box) box.remove();
  for (const sel of BULK_BUTTONS) if ($(sel)) $(sel).hidden = false;
}

// Replace the trigger button with a confirm panel listing the titles it will act on.
// onConfirm runs only if the user clicks the confirm button.
function showConfirm(trigger, verb, victims, onConfirm) {
  hideConfirm();

  const box = el('div', 'confirm');
  box.id = 'confirm';
  box.append(el('div', 'confirm-title', `${verb} ${plural(victims.length, 'tab')}?`));

  const list = el('ul', 'confirm-list');
  for (const t of victims) {
    const li = el('li', null, t.title || t._url || '(untitled)');
    li.title = t._url;
    list.append(li);
  }

  const ok = el('button', 'confirm-ok', `${verb} ${plural(victims.length, 'tab')}`);
  ok.type = 'button';
  const cancel = el('button', 'confirm-cancel', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', hideConfirm);
  ok.addEventListener('click', () => {
    hideConfirm();
    onConfirm();
  });

  const actions = el('div', 'confirm-actions');
  actions.append(cancel, ok);
  box.append(list, actions);

  trigger.hidden = true;
  $('.actions').after(box);
  cancel.focus();
}

function closeAllDuplicates() {
  const victims = planDuplicateClose();
  if (!victims.length) return;
  showConfirm($('#close-dupes'), 'Close', victims, async () => {
    const closed = await closeTabs(victims);
    const failed = victims.length - closed.length;
    showStatus(`Closed ${plural(closed.length, 'tab')}${failed ? `; ${failed} could not be closed` : ''}`);
  });
}

const staleTabs = () => state.tabs.filter((t) => daysUntouched(t) >= 7);
const discardableStale = () => staleTabs().filter((t) => !t.discarded && !t.active);

// Reversible, so no confirm.
async function discardAllStale() {
  const targets = discardableStale();
  if (!targets.length) return;
  const n = await discardTabs(targets);
  const failed = targets.length - n;
  showStatus(`Discarded ${plural(n, 'tab')}${failed ? `; ${failed} could not be discarded` : ''}`);
}

function archiveAllStale() {
  const victims = staleTabs();
  if (!victims.length) return;
  showConfirm($('#archive-stale'), 'Bookmark and close', victims, () => archiveTabs(victims));
}

// Name and version come from the manifest, so the heading can never drift from
// what Chrome actually installed.
function showBrand() {
  const name = $('#app-name');
  const version = $('#app-version');
  if (!name && !version) return;
  const manifest = chrome.runtime.getManifest();
  if (name) name.textContent = manifest.name;
  if (version) version.textContent = `v${manifest.version}`;
}

// Wire up whichever shared controls this page has, then load. Call once per page.
function initTabber(opts = {}) {
  Object.assign(options, opts);
  showBrand();

  $('#search')?.addEventListener('input', (e) => {
    state.query = e.target.value;
    render();
  });

  for (const btn of document.querySelectorAll('.toggle[data-sort]')) {
    btn.addEventListener('click', () => {
      state.sort = btn.dataset.sort;
      state.colSort = null;
      for (const b of document.querySelectorAll('.toggle[data-sort]')) {
        b.setAttribute('aria-pressed', String(b === btn));
      }
      render();
    });
  }

  for (const btn of document.querySelectorAll('.toggle[data-filter]')) {
    btn.addEventListener('click', () => {
      const key = btn.dataset.filter;
      state.filters[key] = !state.filters[key];
      btn.setAttribute('aria-pressed', String(state.filters[key]));
      render();
    });
  }

  $('#close-dupes').addEventListener('click', closeAllDuplicates);
  $('#discard-stale').addEventListener('click', discardAllStale);
  $('#archive-stale')?.addEventListener('click', archiveAllStale);
  $('#measure-pages')?.addEventListener('click', requestAndMeasure);
  $('#undo').addEventListener('click', runUndo);

  restoreUndo();
  load();
}
