'use strict';

// ---------- small helpers ----------

const $ = sel => document.querySelector(sel);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store = {
  get(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  },
  set(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
};

const VERSION = 34; // bump with docs/version.txt on every release
const COMMUNITY = 'Verdana Village';
const START = [1323, 204]; // main entry guard house, in map image pixels
const ARRIVED_M = 25;
const UPLOADS_AT_ONCE = 2;  // parallel photo uploads; Google handles two comfortably      // closer than this counts as being at the lot
const STAGES = [
  { id: 'prep', label: 'Lot prep', text: 'The homesite has been cleared and is being prepared for the foundation.' },
  { id: 'slab', label: 'Foundation', text: 'The foundation has been poured.' },
  { id: 'walls', label: 'Walls going up', text: 'The walls are going up, with block and framing work underway.' },
  { id: 'roof', label: 'Roof on', text: 'The roof is on and the windows are going in.' },
  { id: 'exterior', label: 'Exterior finish', text: 'The exterior is being finished, with stucco and paint work underway.' },
  { id: 'drywall', label: 'Drywall', text: 'Inside, the drywall is up and the rooms are taking shape.' },
  { id: 'interior', label: 'Interior finishes', text: 'Interior finishes are going in, including cabinets, tile and trim.' },
  { id: 'final', label: 'Final touches', text: 'The home is in its final touches, with the driveway, landscaping and last details being completed.' },
  { id: 'complete', label: 'Complete', text: 'The home looks complete from the outside.' },
];

// the Google web app address is not a secret (it is in the agents' link), so the app knows it from the start
const DEFAULT_URL = 'https://script.google.com/macros/s/AKfycbw4puVGwkRwzw54KgcKU9jXTq3ym1Y3BISzGLy9amlQ81ctkVEktvMAOrtDeoAvEHAo9g/exec';
let settings = store.get('settings', { url: '', token: '', expireDays: 13 });
if (!settings.url) { settings.url = DEFAULT_URL; store.set('settings', settings); }
// a private restore link (#restore=TOKEN) puts the owner token back after the phone forgets it
(function restoreFromLink() {
  const m = /[#&]restore=([^&]+)/.exec(location.hash);
  if (!m) return;
  settings.token = decodeURIComponent(m[1]);
  settings.adopted = false; // load the real setup from Google, never overwrite it
  store.set('settings', settings);
  window.history.replaceState(null, '', location.pathname + location.search); // the token does not stay in the address bar
})();
if (!settings.nextRun) { settings.nextRun = '2026-10-11'; store.set('settings', settings); } // first countdown; rolls forward two weeks after each run
if (!settings.days13) { settings.expireDays = 13; settings.days13 = true; store.set('settings', settings); } // one-time move from 11 to 13 days
let agents = store.get('agents', [
  { name: 'Justin', color: '#46b1e1', email: '' },
  { name: 'Gita', color: '#f2cfee', email: '' },
  { name: 'Derek', color: '#ffff00', email: '' },
]);
let run = store.get('run', null);          // current photo run
let history = store.get('history', {});    // lot -> { date, stage } from the last visit
let master = { lots: {}, image: { w: 1, h: 1 } };
let currentLot = null;
let lotStep = 'find';
let zoom = 4;

function saveRun() {
  try { store.set('run', run); } catch (e) {
    // storage is full: the star snapshots are the only big thing in a run
    run.lots.forEach(l => { delete l.thumb; });
    try { store.set('run', run); } catch (e2) {
      run.lots.forEach(l => (l.photos || []).forEach(ph => { delete ph.thumb; }));
      store.set('run', run);
    }
  }
}
const agentColor = name => (agents.find(a => a.name === name) || {}).color || '#cccccc';
const lotOf = n => run.lots.find(l => l.lot === n);
const niceDate = d => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };

async function api(action, body) {
  if (!settings.url) throw new Error('Add the Google web app URL in Settings first.');
  // a request with no answer (weak signal, or cut off while the app was in the background) gives up and is retried
  const ctl = new AbortController();
  liveRequests.add(ctl);
  const timer = setTimeout(() => ctl.abort(), /^(upload|getPhoto|replacePhoto)$/.test(action) ? 180000 : 90000);
  try {
    // text/plain body keeps this a "simple" request, which Apps Script web apps need
    const res = await fetch(settings.url, { method: 'POST', body: JSON.stringify(Object.assign({ action, token: settings.token }, body)), signal: ctl.signal });
    const out = await res.json();
    if (!out.ok) throw new Error(out.error || 'Request failed');
    return out;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(ctl.why === 'resume' ? 'restarted after the app was in the background' : 'no answer from Google in time (weak signal)');
    throw e;
  } finally {
    clearTimeout(timer);
    liveRequests.delete(ctl);
  }
}
const liveRequests = new Set(); // requests in progress

const toBase64 = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1]);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

// ---------- upload queue (IndexedDB so photos survive a reload) ----------

// Two stores: "queue" holds the small details of each item waiting to send, "bufs" holds each photo's bytes.
// Listing what is waiting reads only the details, so 80 photos waiting never means hundreds of MB in memory.
let db = null;
function openDb() {
  db = new Promise((resolve, reject) => {
    const req = indexedDB.open('pulte-pics', 2);
    req.onupgradeneeded = e => {
      const d = req.result;
      if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('bufs')) d.createObjectStore('bufs', { keyPath: 'id' });
      if (e.oldVersion === 1) {
        // photos saved by the older version kept their bytes inline: move them across, nothing is dropped
        const t = req.transaction, b = t.objectStore('bufs');
        t.objectStore('queue').openCursor().onsuccess = ev => {
          const c = ev.target.result;
          if (!c) return;
          const it = c.value;
          if (it.buf || it.blob) {
            b.put({ id: it.id, buf: it.buf, blob: it.blob });
            delete it.buf; delete it.blob;
            c.update(it);
          }
          c.continue();
        };
      }
    };
    req.onsuccess = () => {
      const d = req.result;
      // iPhone can close the connection while the app is in the background: open a new one next time
      d.onclose = () => { db = null; };
      d.onversionchange = () => { d.close(); db = null; };
      resolve(d);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('the app is open twice; close the other copy'));
  });
  return db;
}
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(what + ' did not answer')), ms))]);

/** One storage transaction over the named stores. A dropped connection is opened again and the work tried once more. */
async function tx(names, mode, fn, again) {
  try {
    const d = await withTimeout(db || openDb(), 10000, 'Phone storage');
    return await withTimeout(new Promise((resolve, reject) => {
      const t = d.transaction(names, mode);
      const r = fn(...[].concat(names).map(n => t.objectStore(n)));
      t.oncomplete = () => resolve(r && r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Phone storage cancelled the change'));
    }), 20000, 'Phone storage');
  } catch (e) {
    if (again) throw e;
    try { if (db) (await db).close(); } catch (x) { /* already gone */ }
    db = null;
    return tx(names, mode, fn, true);
  }
}

// If the phone refuses to store an item, it waits in memory instead, so nothing taken is dropped
// while the app stays open.
const memQueue = [];
const queuePut = async item => {
  try {
    if (item.buf) {
      const meta = Object.assign({}, item);
      delete meta.buf;
      await tx(['queue', 'bufs'], 'readwrite', (q, b) => { b.put({ id: item.id, buf: item.buf }); return q.put(meta); });
    } else {
      await tx('queue', 'readwrite', q => q.put(item));
    }
  } catch (e) {
    memQueue.push(item);
    // warn plainly: these photos are lost if the app is closed before they send
    setStatus('Phone storage refused a photo. Keep this app open until everything is sent.', 'err');
  }
};
const queueDel = async id => {
  const i = memQueue.findIndex(m => m.id === id);
  if (i >= 0) { memQueue.splice(i, 1); return; }
  await tx(['queue', 'bufs'], 'readwrite', (q, b) => { b.delete(id); return q.delete(id); });
};
/**
 * Everything waiting, oldest first. When the phone's storage cannot be read right now the list is marked
 * partial: that is never taken to mean "nothing is waiting".
 */
const queueAll = async () => {
  let stored = [], partial = false;
  try { stored = await tx('queue', 'readonly', q => q.getAll()); } catch (e) { partial = true; }
  const all = stored.concat(memQueue).sort((a, b) => a.t - b.t);
  all.partial = partial;
  return all;
};
/** A waiting photo's bytes, read only when it is about to go up. */
async function photoBytes(it) {
  if (it.buf) return new Blob([it.buf]);
  if (it.blob) return it.blob;
  const row = await tx('bufs', 'readonly', b => b.get(it.id));
  if (!row) throw new Error('MISSING');
  return row.buf ? new Blob([row.buf]) : row.blob;
}

/** A photo whose bytes never made it into storage: take it off the lot, and put the lot back on the route if it has none left. */
function lostPhotos(lotsLost) {
  if (!lotsLost.length) return;
  lotsLost.forEach(n => { const l = lotOf(n); if (l && !l.count) l.done = false; });
  saveRun();
  setTimeout(() => alert('Some photos of lot ' + lotsLost.join(', ') + ' were not saved on this phone before it closed. Please retake ' + (lotsLost.length === 1 ? 'that lot' : 'those lots') + '.'), 300);
}

/** Drop photos that were counted but never made it into the queue, so the numbers are honest. */
async function reconcile() {
  if (!run) return;
  const items = await queueAll();
  if (items.partial) return; // storage could not be read just now: change nothing
  const lost = [];
  run.lots.forEach(l => {
    const waiting = items.filter(i => i.type === 'photo' && i.date === run.date && i.lot === l.lot).map(i => i.name);
    l.seq = Math.max(l.seq || 0, l.count || 0);
    const before = (l.photos || []).length;
    l.photos = (l.photos || []).filter(ph => ph.id || waiting.indexOf(ph.name) >= 0);
    if (l.photos.length < before) lost.push(l.lot);
    l.count = l.sent + waiting.length;
  });
  saveRun();
  lostPhotos(lost);
}

let pumping = false;
let delivery = store.get('delivery', { lastOk: '', lastError: '' }); // shown in Settings
let wakeLock = null;

async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
    }
  } catch (e) { /* wake lock is a nice-to-have */ }
}

function setStatus(text, cls) {
  const el = $('#status');
  el.textContent = text;
  el.className = cls || '';
}

async function pump() {
  if (pumping || !settings.url) return;
  pumping = true;
  let fails = 0, readFails = 0;
  try {
    for (;;) {
      const items = await queueAll();
      const photos = items.filter(i => i.type === 'photo').length;
      if (items.partial && !items.length) {
        // the saved photos could not be read just now: they are still there, so never say "all sent"
        if (++readFails > 5) { setStatus('Could not read the photos saved on this phone. Close the app fully and open it again. Nothing is deleted.', 'err'); break; }
        setStatus('Reopening the photos saved on this phone...', 'busy');
        await sleep(3000);
        continue;
      }
      if (!items.partial) readFails = 0;
      if (!items.length) {
        setStatus(run ? 'Everything is sent.' : 'Connected.');
        // last lot is in: tell the agents without being asked
        if (run && run.phase === 'route' && !run.notified && run.lots.length && run.lots.every(l => l.done)) {
          run.notified = true;
          saveRun();
          try {
            const out = await notifyAgents();
            rollNextRun();
            setStatus('Everything is sent. Emailed: ' + (out.sent.join(', ') || 'nobody') + '.');
          } catch (e) {
            run.notified = false;
            saveRun();
            setStatus('Everything is sent, but the agent email failed: ' + e.message, 'err');
          }
        }
        break;
      }
      if (!navigator.onLine) { setStatus('Offline. ' + photos + ' photos waiting.', 'err'); break; }
      keepAwake(true);
      // photos go up two at a time; lot lists and notes go on their own, in order
      const batch = items[0].type === 'photo' ? items.filter(i => i.type === 'photo').slice(0, UPLOADS_AT_ONCE) : [items[0]];
      setStatus(items[0].type === 'plan' ? 'Sending the lot list...' : 'Sending lot ' + items[0].lot + '. ' + photos + ' photos left. Keep this screen open.', 'busy');
      const results = await Promise.all(batch.map(sendItem));
      const failed = results.filter(r => r !== true);
      if (!failed.length) { fails = 0; continue; }
      fails++;
      delivery.lastError = new Date().toLocaleString() + ': ' + failed[0];
      store.set('delivery', delivery);
      if (/limit exceeded|storage ?quota|insufficient/i.test(failed[0])) {
        // Google refused to make the file: almost always a full Google storage (Drive trash counts too).
        // Waiting longer between tries keeps the script from being throttled on top of that.
        setStatus('Google Drive refused the photo (' + failed[0] + '). Your Google storage is probably full. ' + photos + ' photos are safe on this phone and will send once there is room. Retrying every 3 minutes.', 'err');
        await nap(180000);
        continue;
      }
      setStatus('Send failed, retrying: ' + failed[0], 'err');
      await nap(Math.min(60000, 4000 * fails));
    }
  } finally {
    pumping = false;
    keepAwake(false);
  }
}

/** Deliver one queued item. Returns true, or the error message. */
const inFlight = new Set(); // queue ids being uploaded right now
async function sendItem(it) {
      inFlight.add(it.id);
      try {
        if (it.type === 'photo') {
          let bytes;
          try { bytes = await photoBytes(it); } catch (e) {
            if (e.message !== 'MISSING') throw e;
            // the details were saved but the photo itself never was: nothing to send, so say which lot to retake
            await queueDel(it.id);
            const l = run && run.date === it.date && lotOf(it.lot);
            if (l) {
              l.photos = (l.photos || []).filter(ph => ph.name !== it.name);
              l.count = Math.max(0, l.count - 1);
              lostPhotos([l.lot]);
            }
            return true;
          }
          // a Google answer that the photo was already there (a resend) counts the same as a new upload
          const up = await api('upload', { community: it.community, date: it.date, agent: it.agent, lot: it.lot, name: it.name, mime: it.mime, data: await toBase64(bytes) });
          bytes = null;
          const lot = run && run.date === it.date && lotOf(it.lot);
          if (lot) {
            // the Drive file id is the proof this photo arrived; the count is worked out from those, never added up
            const photo = (lot.photos || []).find(ph => ph.name === it.name);
            if (photo) { photo.id = up.id; lot.sent = lot.photos.filter(ph => ph.id).length; }
            else lot.sent++;
            saveRun(); renderRoute(); renderLot();
          }
        } else if (it.type === 'plan') {
          await api('plan', { community: it.community, date: it.date, lots: it.lots });
        } else {
          await api('note', { community: it.community, date: it.date, agent: it.agent, lot: it.lot, stage: it.stage, note: it.note });
        }
        await queueDel(it.id);
        delivery = { lastOk: new Date().toLocaleString() + ' (lot ' + it.lot + ', ' + it.type + ')', lastError: '' };
        store.set('delivery', delivery);
        return true;
      } catch (e) {
        return 'lot ' + it.lot + ' ' + it.type + ': ' + e.message;
      } finally {
        inFlight.delete(it.id);
      }
}
/** A wait between retries that ends early when the app comes back to the screen or the signal returns. */
let wakePump = null;
const nap = ms => new Promise(r => { wakePump = r; setTimeout(r, ms); });
window.addEventListener('online', () => { if (wakePump) wakePump(); pump(); });
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (wakePump) wakePump();
  // back from another app: a send cut off while away would otherwise hang, so start it again
  // (Google skips a photo it already has, so a resend never makes a copy)
  if (hiddenAt && Date.now() - hiddenAt > 5000) liveRequests.forEach(c => { c.why = 'resume'; c.abort(); });
  pump();
});

// ---------- tabs ----------

function show(tab) {
  ['run', 'lot', 'map', 'settings', 'fix'].forEach(v => $('#view-' + v).classList.toggle('hide', v !== tab));
  document.querySelectorAll('nav .tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === (tab === 'lot' ? 'run' : tab === 'fix' ? 'settings' : tab)));
  if (tab === 'map') renderMap(true);
  if (tab === 'settings') renderSettings();
  if (tab !== 'lot') currentLot = null;
  window.scrollTo(0, 0);
}
document.querySelectorAll('nav .tabs button').forEach(b => b.addEventListener('click', () => show(b.dataset.tab)));

// ---------- run: start ----------

function renderRun() {
  const phase = run ? run.phase : past ? 'past' : 'start';
  $('#run-start').classList.toggle('hide', phase !== 'start');
  $('#past-picker').classList.toggle('hide', phase !== 'start');
  $('#run-past').classList.toggle('hide', phase !== 'past');
  if (phase === 'start') { loadPastRuns(); loadNextList(); }
  else $('#next-list-card').classList.add('hide');
  if (phase === 'past') { renderPast(); $('#headsub').textContent = COMMUNITY + ' · ' + niceDate(past.date) + ' (past run)'; return; }
  $('#run-review').classList.toggle('hide', phase !== 'review');
  $('#run-route').classList.toggle('hide', phase !== 'route');
  $('#headsub').textContent = COMMUNITY + (run ? ' · ' + niceDate(run.date) : '');
  if (phase === 'start') $('#run-date').value = $('#run-date').value || today();
  if (phase === 'review') renderReview();
  if (phase === 'route') renderRoute();
}

function newRun(lots, warnings) {
  run = { community: COMMUNITY, date: $('#run-date').value || today(), phase: 'review', lots: lots, order: [], warnings: warnings || [] };
  saveRun();
  renderRun();
}

const blankLot = (lot, agent) => ({ lot: lot, agent: agent || '', flag: '', stage: '', extra: '', count: 0, sent: 0, done: false });

$('#btn-manual').addEventListener('click', () => newRun([]));
$('#map-file').addEventListener('change', e => {
  const f = e.target.files[0];
  $('#map-name').textContent = f ? f.name : 'Choose the PDF';
  document.querySelector('.drop').classList.toggle('has', !!f);
});

$('#btn-read').addEventListener('click', async () => {
  const file = $('#map-file').files[0];
  const msg = $('#read-msg');
  if (!file) { msg.textContent = 'Choose the map PDF first.'; return; }
  if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) { msg.textContent = 'The map has to be the PDF the agents send. For a screenshot, add the lots by hand.'; return; }
  $('#btn-read').disabled = true;
  try {
    const out = await MapRead.readMap(file, master, agents, text => { msg.textContent = text; });
    // the legend on the map is the authority on each agent's star color
    out.legend.forEach(e => {
      const a = agents.find(g => g.name.toLowerCase() === e.name.toLowerCase());
      if (a) a.color = e.color;
    });
    store.set('agents', agents);
    const lots = out.lots.map(r => Object.assign(blankLot(r.lot, r.agent), { flag: r.flag, thumb: r.thumb, star: r.color }));
    msg.textContent = '';
    if (!lots.length) out.warnings.push('No stars were found on this map.');
    newRun(lots, out.warnings);
  } catch (e) {
    msg.textContent = 'Could not read the map: ' + e.message;
  }
  $('#btn-read').disabled = false;
});

// ---------- run: review ----------

function problems(l, i) {
  const out = [];
  if (!master.lots[l.lot]) out.push('Not a lot on the master map');
  if (run.lots.findIndex(o => o.lot === l.lot) !== i) out.push('Listed twice');
  if (!l.agent) out.push('Pick an agent');
  return out;
}

function renderReview() {
  const bad = run.lots.filter((l, i) => problems(l, i).length || l.flag).length;
  $('#review-sum').textContent = run.lots.length + ' lots: ' + agents.map(a => a.name + ' ' + run.lots.filter(l => l.agent === a.name).length).join(', ') + '. ' +
    (bad ? bad + ' need a look, shown first.' : 'Every lot number is on the master map.');
  $('#review-warn').innerHTML = (run.warnings || []).map(w => `<div class="notice">${esc(w)}</div>`).join('');
  const rows = run.lots.map((l, i) => ({ l, i, p: problems(l, i) }));
  rows.sort((a, b) => ((b.p.length || b.l.flag ? 1 : 0) - (a.p.length || a.l.flag ? 1 : 0)) || (a.l.lot - b.l.lot));
  $('#review-list').innerHTML = rows.map(({ l, i, p }) => `
    <div class="card review-card ${p.length || l.flag ? 'warn' : ''}">
      ${l.thumb ? `<img class="thumb" src="${l.thumb}" alt="Star on the agents' map">` : '<div class="thumb"></div>'}
      <div>
        <div class="fields">
          <input type="number" inputmode="numeric" aria-label="Lot number" data-i="${i}" data-f="lot" value="${l.lot || ''}" placeholder="Lot">
          <select data-i="${i}" data-f="agent" aria-label="Agent" style="box-shadow: inset 5px 0 0 ${esc(l.star || agentColor(l.agent))}">
            <option value="">Agent?</option>
            ${agents.map(a => `<option ${a.name === l.agent ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
          </select>
        </div>
        ${p.concat(l.flag ? [l.flag] : []).map(t => `<div class="flag">${esc(t)}</div>`).join('')}
        <div class="acts">
          ${l.flag ? `<button class="small" data-i="${i}" data-f="ok">Looks right</button>` : ''}
          <button class="small ghost" data-i="${i}" data-f="del">Remove</button>
        </div>
      </div>
    </div>`).join('');
}

$('#review-list').addEventListener('change', e => {
  const i = e.target.dataset.i, f = e.target.dataset.f;
  if (i == null) return;
  if (f === 'lot') run.lots[i].lot = Number(e.target.value);
  if (f === 'agent') run.lots[i].agent = e.target.value;
  saveRun();
  renderReview();
});
$('#review-list').addEventListener('click', e => {
  const i = e.target.dataset.i, f = e.target.dataset.f;
  if (f === 'del') run.lots.splice(i, 1);
  else if (f === 'ok') run.lots[i].flag = '';
  else return;
  saveRun();
  renderReview();
});
$('#btn-add').addEventListener('click', () => {
  run.lots.unshift(blankLot(0, ''));
  saveRun();
  renderReview();
});
$('#btn-discard').addEventListener('click', () => {
  if (!confirm('Throw away this lot list?')) return;
  run = null;
  saveRun();
  renderRun();
});

// ---------- route ready on its own ----------

/** The next run date, never one that has passed (runs are every other Sunday). */
function upcomingRun(d) {
  if (!d) return '';
  const t = new Date(d + 'T12:00:00');
  while (t.toISOString().slice(0, 10) < today()) t.setDate(t.getDate() + 14);
  return t.toISOString().slice(0, 10);
}

/**
 * With nothing worked on saved on this phone, pick up where things stand in Google:
 * today's run if it was already started, otherwise (within two days of the next run) the agents' list.
 * An automatic route is only a draft: it follows the agents' list until the first photo is taken,
 * and nothing is sent to Google before then.
 */
let autoBusy = false;
async function autoRoute() {
  if (autoBusy || !settings.token || (settings.backend || 0) < 11 || past) return;
  const draft = run && run.auto && !run.lots.some(l => l.count || l.done);
  if (run && !draft) return;
  autoBusy = true;
  try {
    let lots = null, date = '', resumed = false;
    const tv = await api('teamView', { date: today() });
    if (tv.run && tv.run.date === today() && tv.run.agents.some(a => a.lots.some(l => l.files.length))) {
      // today's run was started and this phone forgot it: carry on from what is in Google
      date = today(); resumed = true;
      lots = [];
      tv.run.agents.forEach(a => a.lots.forEach(l => lots.push(Object.assign(blankLot(Number(l.lot), a.name), {
        stage: '', count: l.files.length, sent: l.files.length, done: l.files.length > 0, seq: l.files.length + 20,
        photos: l.files.map(f => ({ name: f.name, id: f.id, thumb: 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(f.id) + '&sz=w200' })),
      }))));
    } else {
      const list = await api('nextList', {});
      date = upcomingRun(list.nextRun || settings.nextRun);
      const daysAway = date ? Math.round((new Date(date + 'T12:00:00') - new Date(today() + 'T12:00:00')) / 86400000) : 99;
      if (!list.lots.length || daysAway > 2) return;
      const names = agents.map(g => g.name);
      lots = list.lots.filter(p => master.lots[p[0]]).map(p => blankLot(Number(p[0]), names.indexOf(p[1]) >= 0 ? p[1] : ''));
      if (draft && run.date === date && run.lots.map(l => l.lot + l.agent).join() === lots.map(l => l.lot + l.agent).join()) return; // already up to date
    }
    const nums = lots.map(l => l.lot).filter(n => master.lots[n]);
    const plan = await Route.plan(nums.map(n => master.lots[n]), START, master.grid.cell);
    const order = plan.order.map(i => nums[i]);
    const paths = {};
    plan.order.forEach((i, k) => { paths[nums[i]] = plan.paths[k]; });
    // a local run started meanwhile always wins
    if (run && !(run.auto && !run.lots.some(l => l.count || l.done))) return;
    run = { community: COMMUNITY, date: date, phase: 'route', lots: lots, order: order, paths: paths, warnings: [], auto: !resumed, planSent: resumed };
    saveRun();
    renderRun();
    if (!$('#view-map').classList.contains('hide')) renderMap(true);
    setStatus(resumed ? "Picked up today's run from Google." : "Route ready from the agents' list.");
  } catch (e) {
    /* nothing to pick up: the start screen stays */
  } finally {
    autoBusy = false;
  }
}

// ---------- start the next run from the agents' list ----------

let nextList = null;

async function loadNextList() {
  $('#next-list-card').classList.add('hide');
  if (!settings.url || (settings.backend || 0) < 11) return;
  try {
    nextList = await api('nextList', {});
    if (!nextList.lots.length) return;
    const by = {};
    nextList.lots.forEach(p => { by[p[1]] = (by[p[1]] || 0) + 1; });
    $('#next-list-sum').innerHTML = '<b>' + nextList.lots.length + ' lots</b>: ' + Object.keys(by).map(n => esc(n) + ' ' + by[n]).join(', ') + '.';
    const verb = { add: 'added', remove: 'removed', move: 'moved' };
    const changes = (nextList.changes || []).slice().reverse();
    $('#next-list-changes').innerHTML = changes.length
      ? 'Changes since the last run: ' + changes.map(c => esc(c.by || 'someone') + ' ' + verb[c.op] + ' ' + esc(c.lot) + (c.op === 'move' ? ' to ' + esc(c.agent) : c.op === 'add' && c.agent !== c.by ? ' for ' + esc(c.agent) : '')).join('; ') + '.'
      : 'No changes since the last run.';
    $('#next-list-card').classList.remove('hide');
  } catch (e) { /* the map upload still works */ }
}

$('#btn-next-list').addEventListener('click', () => {
  if (!nextList) return;
  const names = agents.map(g => g.name);
  const lots = nextList.lots.filter(p => master.lots[p[0]]).map(p => blankLot(Number(p[0]), names.indexOf(p[1]) >= 0 ? p[1] : ''));
  const verb = { add: 'added', remove: 'removed', move: 'moved' };
  const notes = (nextList.changes || []).slice().reverse().map(c => 'From the agents: ' + (c.by || 'someone') + ' ' + verb[c.op] + ' lot ' + c.lot + (c.op === 'move' ? ' to ' + c.agent : c.op === 'add' && c.agent !== c.by ? ' for ' + c.agent : '') + '.');
  newRun(lots, notes);
});

// ---------- past runs: read-only, from the same data the agents see ----------

let past = null; // { date, community, lots: [{ lot, agent, files, stage, note, sent, pending }], order, paths }
let pastOpen = null; // lot whose photos are expanded in the list

async function loadPastRuns() {
  if (!settings.url || (settings.backend || 0) < 9) return;
  try {
    const out = await api('teamView', {});
    const dates = (out.runs || []).map(r => r.date);
    $('#past-picker').classList.toggle('hide', !dates.length || !!run);
    $('#past-date').innerHTML = dates.map(d => `<option value="${d}">${esc(niceDate(d))}</option>`).join('');
  } catch (e) { $('#past-picker').classList.add('hide'); }
}

$('#btn-past').addEventListener('click', async () => {
  const date = $('#past-date').value;
  if (!date) return;
  const btn = $('#btn-past');
  btn.disabled = true; btn.textContent = 'Loading...';
  try {
    const out = await api('teamView', { date: date });
    if (!out.run) throw new Error('That run has no photos.');
    const lots = [];
    out.run.agents.forEach(a => a.lots.forEach(l => lots.push(Object.assign({ agent: a.name }, l, { lot: Number(l.lot) }))));
    past = { date: out.run.date, community: out.run.community, lots: lots, order: [], paths: {} };
    // the route is re-planned from the lot list; it is saved on this phone so it only takes a moment once
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('pastRoute:' + past.date)); } catch (e) { saved = null; }
    const nums = lots.filter(l => master.lots[l.lot]).map(l => l.lot);
    if (saved && saved.order && saved.order.length === nums.length && saved.order.every(n => nums.indexOf(n) >= 0)) {
      past.order = saved.order; past.paths = saved.paths || {};
    } else {
      btn.textContent = 'Drawing the route...';
      await sleep(30);
      const plan = await Route.plan(nums.map(n => master.lots[n]), START, master.grid.cell);
      past.order = plan.order.map(i => nums[i]);
      plan.order.forEach((i, k) => { past.paths[nums[i]] = plan.paths[k]; });
      try { localStorage.setItem('pastRoute:' + past.date, JSON.stringify({ order: past.order, paths: past.paths })); } catch (e) { /* only a convenience */ }
    }
    lots.filter(l => !master.lots[l.lot]).forEach(l => past.order.push(l.lot));
    pastOpen = null;
    renderRun();
    window.scrollTo(0, 0);
  } catch (e) {
    alert('Could not load that run: ' + e.message);
  }
  btn.disabled = false; btn.textContent = 'Show';
});
$('#past-back').addEventListener('click', () => { past = null; renderRun(); });

const pastLot = n => past.lots.find(l => l.lot === n);

function renderPast() {
  const shot = past.lots.filter(l => l.files.length).length, total = past.lots.length;
  $('#past-title').textContent = niceDate(past.date) + ' run';
  $('#past-pct').textContent = shot + ' of ' + total + ' photographed';
  $('#past-bar').style.width = (shot / Math.max(1, total) * 100) + '%';
  $('#past-sum').innerHTML = agents.filter(a => past.lots.some(l => l.agent === a.name)).map(a => {
    const mine = past.lots.filter(l => l.agent === a.name);
    return `<span class="achip"><span class="dot" style="background:${esc(a.color)}"></span>${esc(a.name)} <b>${mine.filter(l => l.files.length).length}/${mine.length}</b></span>`;
  }).join('');
  $('#past-list').innerHTML = past.order.map((n, i) => {
    const l = pastLot(n);
    if (!l) return '';
    const pill = l.files.length ? `<span class="pill done">${l.files.length} photo${l.files.length === 1 ? '' : 's'}</span>` : '<span class="pill part">No photos</span>';
    const open = pastOpen === n ? `<div class="past-photos">
        ${l.stage ? `<div class="muted"><b>${esc(l.stage)}</b>${l.sent ? ' · sent to customer' : ''}</div>` : ''}
        ${l.note ? `<div class="preview" style="margin:8px 0"><div class="preview-label">Customer note</div>${esc(l.note)}</div>` : ''}
        <div class="fix-grid">${l.files.map(f => `<a class="fix-shot" href="https://drive.google.com/file/d/${encodeURIComponent(f.id)}/view" target="_blank" rel="noopener"><img loading="lazy" alt="${esc(f.name)}" src="https://drive.google.com/thumbnail?id=${encodeURIComponent(f.id)}&sz=w300"></a>`).join('')}</div>
      </div>` : '';
    return `<div class="card lot-row past ${l.files.length ? 'done' : ''}" data-past="${n}">
      <div class="row" style="width:100%">
        <span class="order">${l.files.length ? '✓' : i + 1}</span>
        <span class="num">${n}</span>
        <span class="grow who"><span class="dot" style="background:${esc(agentColor(l.agent))}"></span>${esc(l.agent)}</span>
        ${pill}
      </div>${open}
    </div>`;
  }).join('');
}
$('#past-list').addEventListener('click', e => {
  if (e.target.closest('a')) return; // a photo opens in Drive
  const row = e.target.closest('[data-past]');
  if (!row) return;
  const n = Number(row.dataset.past);
  pastOpen = pastOpen === n ? null : n;
  renderPast();
});

// ---------- where am I ----------

let pos = null;          // GPS position in use: steadied, and never replaced by a much rougher reading
let posAt = 0;           // when it was last updated
let heading = null;      // degrees clockwise from north the top of the phone points
let watchId = null;
const GPS_ROUGH_M = 50;  // readings rougher than this (metres) are used only when nothing better is recent

/**
 * Take one GPS reading. The iPhone's first readings are often a rough guess from cell towers, and a
 * reading can jump during a bad moment: those never replace a good recent fix. While standing still or
 * walking slowly, readings are averaged so the dot stops wobbling, trusting the sharper reading more.
 */
function takeFix(c) {
  const now = Date.now();
  const recent = pos && now - posAt < 15000;
  if (recent && c.accuracy > Math.max(GPS_ROUGH_M, pos.accuracy * 2)) return false;
  let lat = c.latitude, lon = c.longitude, acc = c.accuracy;
  if (recent && !(c.speed > 2)) {
    const m = Math.hypot((lat - pos.latitude) * 111320, (lon - pos.longitude) * 111320 * Math.cos(lat * Math.PI / 180));
    if (m < Math.max(c.accuracy, pos.accuracy)) {
      const wNew = 1 / (c.accuracy * c.accuracy), wOld = 0.5 / (pos.accuracy * pos.accuracy);
      lat = (lat * wNew + pos.latitude * wOld) / (wNew + wOld);
      lon = (lon * wNew + pos.longitude * wOld) / (wNew + wOld);
      acc = Math.min(c.accuracy, pos.accuracy * 1.2);
    }
  }
  pos = { latitude: lat, longitude: lon, accuracy: acc };
  posAt = now;
  return true;
}

/** A note when the GPS fix is too rough to trust, with the fix for the most common cause. */
function gpsNote() {
  if (!pos) return '';
  if (Date.now() - posAt > 30000) return 'Waiting for a fresh GPS reading. ';
  if (pos.accuracy > 500) return 'Your phone is only giving an approximate location. Turn on Precise Location: Settings > Privacy & Security > Location Services > Safari Websites > Precise Location. ';
  if (pos.accuracy > 30) return 'GPS is rough right now (within about ' + Math.round(pos.accuracy * 3.281 / 10) * 10 + ' ft), so the dot may be off. It sharpens in a few seconds outside. ';
  return '';
}

/** GPS fix as a point in map pixels, or null when unknown or far outside the community. */
function myMapPoint() {
  if (!pos || !master.geo) return null;
  const g = master.geo;
  const p = [(pos.longitude - g.lon0) / g.dLon, (pos.latitude - g.lat0) / g.dLat];
  const pad = 600;
  return p[0] > -pad && p[1] > -pad && p[0] < master.image.w + pad && p[1] < master.image.h + pad ? p : null;
}

function startGps() {
  if (watchId != null || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition(
    p => { if (takeFix(p.coords)) { renderFind(); moveMapDot(); } },
    () => { if (!pos) $('#find-dist').textContent = 'Location is off'; },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
}

function onOrientation(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;   // iPhone
  else if (e.absolute && e.alpha != null) h = 360 - e.alpha;                    // Android
  if (h == null) return;
  heading = h;
  renderFind();
}

$('#btn-compass').addEventListener('click', async () => {
  try {
    // iPhone only hands out compass readings after a tap on a button
    if (window.DeviceOrientationEvent && DeviceOrientationEvent.requestPermission) {
      if (await DeviceOrientationEvent.requestPermission() !== 'granted') { alert('Compass access was not allowed.'); return; }
    }
    window.addEventListener('deviceorientationabsolute', onOrientation);
    window.addEventListener('deviceorientation', onOrientation);
    $('#btn-compass').classList.add('hide');
  } catch (e) {
    alert('This phone would not share its compass: ' + e.message);
  }
});

// ---------- route ----------

async function planRoute(fromHere) {
  const todo = run.lots.filter(l => !l.done).map(l => l.lot);
  const done = run.order.filter(n => lotOf(n) && lotOf(n).done);
  run.lots.filter(l => l.done && done.indexOf(l.lot) < 0).forEach(l => done.push(l.lot));
  const start = (fromHere && myMapPoint()) || START;
  const plan = await Route.plan(todo.map(n => master.lots[n]), start, master.grid.cell);
  run.order = done.concat(plan.order.map(i => todo[i]));
  run.paths = run.paths || {};   // lot -> road path that leads to it
  plan.order.forEach((i, k) => { run.paths[todo[i]] = plan.paths[k]; });
  run.phase = 'route';
  run.auto = false;
  run.planSent = true;
  saveRun();
  renderRun();
  // the agents' page needs the whole lot list, not just the lots already photographed
  await queuePut({ id: run.date + '/plan', type: 'plan', t: Date.now(), lot: 'list', community: run.community, date: run.date, lots: run.lots.map(l => ({ lot: l.lot, agent: l.agent })) });
  pump();
}

$('#btn-route').addEventListener('click', async () => {
  if (!run.lots.length) { alert('Add at least one lot.'); return; }
  if (run.lots.some((l, i) => problems(l, i).length)) { alert('Fix the lots marked in red first.'); return; }
  $('#btn-route').disabled = true;
  $('#btn-route').textContent = 'Planning the route...';
  await sleep(30);
  try { await planRoute(false); } catch (e) { alert('Could not plan the route: ' + e.message); }
  $('#btn-route').disabled = false;
  $('#btn-route').textContent = 'Build my route';
  startGps();
});
$('#btn-reroute').addEventListener('click', async () => {
  if (!myMapPoint()) { alert('I need your location inside Verdana Village to re-plan from where you are.'); startGps(); return; }
  await planRoute(true);
});
$('#btn-edit').addEventListener('click', () => { run.phase = 'review'; saveRun(); renderRun(); });
$('#btn-go').addEventListener('click', () => { const n = nextLot(); if (n) openLot(n); });

const nextLot = () => run.order.find(n => !lotOf(n).done);

function renderRoute() {
  if (!run || run.phase !== 'route') return;
  const done = run.lots.filter(l => l.done).length;
  const next = nextLot();
  const total = run.lots.length;
  $('#route-title').textContent = !next ? 'All lots done' : done ? done + ' of ' + total + ' lots done' : total + ' lots to shoot';
  $('#route-pct').textContent = Math.round(done / Math.max(1, total) * 100) + '%';
  $('#route-bar').style.width = (done / Math.max(1, total) * 100) + '%';
  $('#route-sum').innerHTML = agents.filter(a => run.lots.some(l => l.agent === a.name)).map(a => {
    const mine = run.lots.filter(l => l.agent === a.name);
    return `<span class="achip"><span class="dot" style="background:${esc(a.color)}"></span>${esc(a.name)} <b>${mine.filter(l => l.done).length}/${mine.length}</b></span>`;
  }).join('');
  $('#btn-go').classList.toggle('hide', !next);
  if (next) $('#btn-go').textContent = 'Go to next lot · ' + next;
  $('#route-list').innerHTML = run.order.map((n, i) => {
    const l = lotOf(n);
    const pill = l.done ? '<span class="pill done">Done</span>' : n === next ? '<span class="pill next">Next</span>' : l.count ? `<span class="pill part">${l.sent}/${l.count} sent</span>` : '';
    return `<div class="card lot-row ${l.done ? 'done' : ''} ${n === next ? 'next' : ''}" data-lot="${n}">
      <span class="order">${l.done ? '✓' : i + 1}</span>
      <span class="num">${n}</span>
      <span class="grow who"><span class="dot" style="background:${esc(agentColor(l.agent))}"></span>${esc(l.agent)}</span>
      ${pill}
    </div>`;
  }).join('');
}
$('#route-list').addEventListener('click', e => {
  const row = e.target.closest('[data-lot]');
  if (row) openLot(Number(row.dataset.lot));
});

/** Once a run is finished, the next one defaults to two weeks later unless a later date is already set. */
function rollNextRun() {
  if (settings.nextRun && settings.nextRun > run.date) return;
  const d = new Date(run.date + 'T12:00:00');
  d.setDate(d.getDate() + 14);
  settings.nextRun = d.toISOString().slice(0, 10);
  store.set('settings', settings);
  syncConfig();
}

const notifyAgents = () => api('notify', { community: run.community, date: run.date, portal: new URL('team.html', location.href).href, backend: settings.url });

$('#btn-notify').addEventListener('click', async () => {
  const waiting = (await queueAll()).length;
  if (waiting && !confirm(waiting + ' items are still sending. Email the agents anyway?')) return;
  if (!waiting && !confirm('Email each agent the link to their photos now?')) return;
  try {
    const out = await notifyAgents();
    rollNextRun();
    run.notified = true;
    saveRun();
    alert('Emailed: ' + (out.sent.join(', ') || 'nobody') + (out.skipped.length ? '\nSkipped: ' + out.skipped.join(', ') : ''));
  } catch (e) {
    alert(e.message);
  }
});
$('#btn-new').addEventListener('click', async () => {
  const waiting = (await queueAll()).length;
  if (!confirm(waiting ? waiting + ' items are still sending and will keep going. Start a new run?' : 'Close this run and start a new one?')) return;
  run = null;
  saveRun();
  renderRun();
});

// ---------- one lot: find it ----------

const MINI_ZOOM = 1.5;  // closest view, screen pixels per map pixel
const MINI_WIDE = 0.25; // widest view
const HERE_M = 30;      // a lot label this close to you counts as the lot you are on

/** Lot whose label is nearest a map point, if it is close enough to be "this lot". */
function lotAt(pt) {
  let best = null, bd = HERE_M / master.geo.mPerPx;
  for (const n in master.lots) {
    const d = Math.hypot(master.lots[n][0] - pt[0], master.lots[n][1] - pt[1]);
    if (d < bd) { bd = d; best = Number(n); }
  }
  return best;
}

let arrivedAt = null; // lot we last announced arrival at
let drive = { lot: null, from: null, pts: null }; // road path from where you are to the lot

/** Keep the driving line fresh: recompute when the lot changes or you have moved about 25 m. */
function refreshDrive(me) {
  const moved = !drive.from || Math.hypot(me[0] - drive.from[0], me[1] - drive.from[1]) * master.geo.mPerPx > 25;
  if (drive.lot === currentLot && !moved) return;
  const lot = currentLot;
  drive = { lot: lot, from: me, pts: drive.lot === lot ? drive.pts : null };
  Route.path(me, master.lots[lot], master.grid.cell).then(pts => {
    if (drive.lot !== lot) return;
    drive.pts = pts;
    renderFind();
  });
}

function renderFind() {
  if (currentLot == null || lotStep !== 'find' || !master.lots[currentLot]) return;
  const [x, y] = master.lots[currentLot];
  const mini = $('#mini');
  const w = mini.clientWidth, h = mini.clientHeight;
  const me = myMapPoint();
  const dx = me ? x - me[0] : 0, dy = me ? y - me[1] : 0;

  // live map: zoomed so you and the lot are both in view, closing in as you get nearer
  const z = me ? Math.max(MINI_WIDE, Math.min(MINI_ZOOM, (Math.min(w, h) - 90) / Math.max(Math.abs(dx), Math.abs(dy), 1))) : MINI_ZOOM;
  const cx = me ? (x + me[0]) / 2 : x, cy = me ? (y + me[1]) / 2 : y;
  const place = (el, pt) => { el.style.left = (w / 2 + (pt[0] - cx) * z) + 'px'; el.style.top = (h / 2 + (pt[1] - cy) * z) + 'px'; };
  mini.style.backgroundSize = (master.image.w * z) + 'px ' + (master.image.h * z) + 'px';
  mini.style.backgroundPosition = (w / 2 - cx * z) + 'px ' + (h / 2 - cy * z) + 'px';
  place($('#mini-target'), [x, y]);

  const dot = $('#mini-me'), here = $('#mini-here');
  const near = [currentLot - 1, currentLot + 1].filter(n => master.lots[n]);
  let hint = near.length ? 'Lot ' + currentLot + ' is next to ' + near.join(' and ') + '.' : '';
  $('#arrow').style.transform = 'rotate(' + (me ? Math.atan2(dx, -dy) * 180 / Math.PI - (heading || 0) : 0) + 'deg)';
  $('#arrow').style.opacity = me ? 1 : 0.25;
  dot.classList.toggle('hide', !me);
  // driving line in screen pixels
  let line = '';
  if (me) {
    refreshDrive(me);
    if (drive.lot === currentLot && drive.pts) {
      const scr = [];
      for (let i = 0; i < drive.pts.length; i += 2) scr.push((w / 2 + (drive.pts[i] - cx) * z).toFixed(1), (h / 2 + (drive.pts[i + 1] - cy) * z).toFixed(1));
      line = polyline(scr, '#fff', 7) + polyline(scr, '#1a73e8', 4);
    }
  }
  $('#mini-path').innerHTML = line;
  const acc = $('#mini-acc');
  acc.classList.toggle('hide', !me);
  if (!me) {
    here.classList.add('hide');
    $('#find-dist').textContent = pos ? 'You are not at Verdana Village' : 'Finding you...';
    $('#find-hint').textContent = gpsNote() + hint + (pos ? ' The live map and compass start once you are in the community.' : '');
    return;
  }
  // the shaded circle is how sure the phone is: you are somewhere inside it
  const r = Math.max(9, Math.min(w, pos.accuracy / master.geo.mPerPx * z));
  acc.style.width = acc.style.height = (2 * r) + 'px';
  place(acc, me);
  place(dot, me);
  dot.classList.toggle('facing', heading != null);
  dot.style.transform = 'rotate(' + (heading || 0) + 'deg)';
  const sure = pos.accuracy <= 30; // only name the lot you are on when the fix is good enough to tell
  const standing = sure ? lotAt(me) : null;
  here.classList.toggle('hide', standing == null || standing === currentLot);
  if (standing != null) place(here, master.lots[standing]);
  const metres = Math.hypot(dx, dy) * master.geo.mPerPx;
  const arrived = standing === currentLot || (sure && metres < ARRIVED_M);
  $('#find-dist').textContent = arrived ? 'You are at lot ' + currentLot : Math.round(metres * 3.281 / 10) * 10 + ' ft away';
  $('.compass').classList.toggle('arrived', arrived);
  $('#btn-here').classList.toggle('pulse', arrived);
  if (arrived && arrivedAt !== currentLot) {
    arrivedAt = currentLot;
    try { navigator.vibrate && navigator.vibrate([60, 40, 60]); } catch (e) { /* not on iPhone */ }
  }
  if (standing != null && standing !== currentLot) hint = 'You are at lot ' + standing + '. ' + hint;
  if (heading == null) hint += ' Turn on the compass to see which way you are facing.';
  $('#find-hint').textContent = gpsNote() + hint;
}

// ---------- one lot: shoot it ----------

function stageNote(l) {
  const stage = STAGES.find(s => s.id === l.stage);
  const prev = history[l.lot] && history[l.lot].date !== run.date ? history[l.lot] : null;
  const parts = [];
  if (stage) {
    parts.push(stage.text);
    if (prev && prev.stage === stage.id) parts.push('This is the same stage as the last update, with work continuing.');
  }
  if (l.extra.trim()) parts.push(l.extra.trim());
  return parts.join(' ');
}

function openLot(n, step) {
  currentLot = n;
  const l = lotOf(n);
  lotStep = step || (l.count || l.done ? 'shoot' : 'find');
  if (!l.stage && history[n]) l.stage = history[n].stage; // start from the last visit's stage
  $('#lot-extra').value = l.extra;
  show('lot');
  currentLot = n; // show() clears it for other tabs
  renderLot();
  startGps();
}

function renderLot() {
  if (currentLot == null || !run) return;
  const l = lotOf(currentLot);
  if (!l) return;
  $('#lot-band').style.setProperty('--c', agentColor(l.agent));
  $('#lot-dot').style.background = agentColor(l.agent);
  $('#lot-agent').textContent = l.agent;
  $('#lot-num').textContent = l.lot;
  $('#lot-count').innerHTML = `<b>${l.count}</b>photo${l.count === 1 ? '' : 's'}${l.count ? ' · ' + l.sent + ' sent' : ''}`;
  $('#lot-find').classList.toggle('hide', lotStep !== 'find');
  $('#lot-shoot').classList.toggle('hide', lotStep !== 'shoot');
  if (lotStep === 'find') { renderFind(); return; }
  // a submitted lot keeps its note in sync if you change it, but the button says it is already in
  $('#btn-done').textContent = (l.done ? 'Already submitted ✓ ' : 'Submit ') + (run.order.some(n => n !== l.lot && !lotOf(n).done) ? '→ next lot' : '→ back to route');
  $('#btn-done').className = l.done ? 'big' : 'good big';
  const photos = l.photos || [];
  $('#lot-photos-sum').textContent = !l.count ? 'No photos yet.'
    : l.sent === l.count ? (l.count === 1 ? 'The photo is in Google Drive.' : 'All ' + l.count + ' photos are in Google Drive.')
    : l.count + ' photos saved in the app. ' + l.sent + ' of ' + l.count + ' delivered to Google Drive so far.';
  $('#lot-photos-sum').className = l.count && l.sent === l.count ? 'ok' : 'muted';
  $('#lot-photos').innerHTML = photos.map((ph, i) => `
    <${ph.id ? `a href="https://drive.google.com/file/d/${esc(ph.id)}/view" target="_blank" rel="noopener"` : 'span'} class="shot ${ph.id ? 'sent' : ''}">
      ${ph.thumb ? `<img src="${ph.thumb}" alt="${esc(ph.name)}">` : ''}<b>${ph.id ? '✓' : '…'}</b><i class="del" data-del="${i}" role="button" aria-label="Delete this photo">×</i>
    </${ph.id ? 'a' : 'span'}>`).join('');
  $('#stage-chips').innerHTML = STAGES.map(s => `<button data-stage="${s.id}" class="${s.id === l.stage ? 'on' : ''}">${esc(s.label)}</button>`).join('');
  $('#lot-preview').textContent = stageNote(l) || 'Pick a stage and the customer note is written for you.';
}

/** Small preview of a photo, from a canvas or an image file. */
async function makeThumb(source) {
  try {
    const img = source instanceof HTMLCanvasElement ? source : await createImageBitmap(source);
    const size = 96, side = Math.min(img.width, img.height);
    const c = document.createElement('canvas');
    c.width = c.height = size;
    c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
    return c.toDataURL('image/jpeg', 0.5);
  } catch (e) {
    return '';
  }
}

/** Queue one photo for upload. The file goes up untouched. */
async function queuePhoto(blob, ext, thumbSource) {
  const l = lotOf(currentLot);
  if (run.auto && !run.planSent) {
    run.planSent = true;
    run.auto = false;
    await queuePut({ id: run.date + '/plan', type: 'plan', t: Date.now() - 1, lot: 'list', community: run.community, date: run.date, lots: run.lots.map(x => ({ lot: x.lot, agent: x.agent })) });
  }
  l.seq = Math.max(l.seq || 0, l.count) + 1; // never reuse a file name, even after a lost photo
  const name = 'Lot ' + l.lot + ' - ' + run.date + ' - ' + String(l.seq).padStart(2, '0') + '.' + ext;
  // the photo's record exists before it can upload, so a fast upload always finds it
  const record = { name: name, thumb: '', id: '' };
  (l.photos = l.photos || []).push(record);
  l.count++;
  // stored as raw bytes: iPhone can refuse to store photo objects themselves
  const buf = await new Response(blob).arrayBuffer();
  await queuePut({ id: run.date + '/' + l.lot + '/' + l.seq, type: 'photo', t: Date.now() + l.seq / 1000, community: run.community, date: run.date, agent: l.agent, lot: l.lot, name: name, mime: blob.type || 'image/jpeg', buf: buf });
  record.thumb = await makeThumb(thumbSource || blob);
  saveRun();
}

/** Take back a photo shot by mistake: from the queue if it has not gone yet, otherwise from Google Drive. */
$('#lot-photos').addEventListener('click', async e => {
  const del = e.target.closest('[data-del]');
  if (!del) return;
  e.preventDefault();
  const l = lotOf(currentLot);
  const ph = (l.photos || [])[Number(del.dataset.del)];
  if (!ph || !confirm('Delete this photo? Nobody will see it.')) return;
  try {
    if (ph.id) {
      if ((settings.backend || 0) < 5) { alert('Update the Google script first to delete photos that are already sent.'); return; }
      await api('deletePhoto', { community: run.community, date: run.date, agent: l.agent, lot: l.lot, id: ph.id });
      l.sent = Math.max(0, l.sent - 1);
    } else {
      const queued = (await queueAll()).find(i => i.type === 'photo' && i.name === ph.name && i.lot === l.lot);
      if (!queued || inFlight.has(queued.id)) return alert('That photo is uploading right now. Try again in a few seconds.');
      await queueDel(queued.id);
    }
    l.photos.splice(l.photos.indexOf(ph), 1);
    l.count = Math.max(0, l.count - 1);
    saveRun(); renderLot(); renderRoute();
  } catch (err) {
    alert('Could not delete it: ' + err.message);
  }
});

/** The EXIF orientation tag of a JPEG (1 = stored upright), read from the file header. */
function exifOrientation(buf) {
  const v = new DataView(buf);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return 1;
  let o = 2;
  while (o + 4 < v.byteLength) {
    const marker = v.getUint16(o), len = v.getUint16(o + 2);
    if (marker === 0xFFE1 && o + 10 < v.byteLength && v.getUint32(o + 4) === 0x45786966) {
      const t = o + 10, le = v.getUint16(t) === 0x4949;
      const ifd = t + v.getUint32(t + 4, le);
      if (ifd + 2 > v.byteLength) return 1;
      const n = v.getUint16(ifd, le);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 10 > v.byteLength) break;
        if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le);
      }
      return 1;
    }
    if ((marker & 0xFF00) !== 0xFF00 || marker === 0xFFDA) break;
    o += 2 + len;
  }
  return 1;
}

/**
 * The photo with its rotation built into the pixels. Camera stills and library photos often come off the sensor
 * sideways with only an orientation tag, which Google Drive's previews can ignore. Upright files go up untouched.
 * landscape: also turn a tall picture on its side (camera photos are always landscape).
 */
async function bakeUpright(blob, landscape) {
  const tagged = exifOrientation(await blob.slice(0, 131072).arrayBuffer()) > 1;
  if (!tagged && !landscape) return blob;
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode(); // the browser applies the orientation tag when it decodes
    let w = img.naturalWidth, h = img.naturalHeight;
    const turn = landscape && h > w ? (flip ? -1 : 1) * (tilt || 1) : 0;
    if (!tagged && !turn) return blob;
    const c = document.createElement('canvas');
    c.width = turn ? h : w; c.height = turn ? w : h;
    const ctx = c.getContext('2d');
    if (turn) { ctx.translate(c.width / 2, c.height / 2); ctx.rotate(turn === 1 ? -Math.PI / 2 : Math.PI / 2); ctx.drawImage(img, -w / 2, -h / 2); }
    else ctx.drawImage(img, 0, 0);
    return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
  } catch (e) {
    return blob; // could not decode here (an unusual format): send it as it is
  } finally {
    URL.revokeObjectURL(url);
  }
}

$('#hq').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const fixed = await bakeUpright(file, false);
  await queuePhoto(fixed, fixed === file ? (file.name.split('.').pop() || 'jpg').toLowerCase() : 'jpg');
  renderLot();
  pump();
});

$('#lib').addEventListener('change', async e => {
  for (const file of Array.from(e.target.files)) {
    const fixed = await bakeUpright(file, false);
    await queuePhoto(fixed, fixed === file ? (file.name.split('.').pop() || 'jpg').toLowerCase() : 'jpg');
  }
  e.target.value = '';
  renderLot();
  pump();
});

$('#btn-here').addEventListener('click', () => { lotStep = 'shoot'; renderLot(); openCamera(); });
$('#btn-skip-find').addEventListener('click', () => { lotStep = 'shoot'; renderLot(); });
$('#btn-refind').addEventListener('click', () => { lotStep = 'find'; renderLot(); });
$('#btn-cam').addEventListener('click', openCamera);

$('#stage-chips').addEventListener('click', e => {
  if (!e.target.dataset.stage) return;
  const l = lotOf(currentLot);
  l.stage = l.stage === e.target.dataset.stage ? '' : e.target.dataset.stage;
  saveRun();
  renderLot();
});
$('#lot-extra').addEventListener('input', e => {
  lotOf(currentLot).extra = e.target.value;
  saveRun();
  $('#lot-preview').textContent = stageNote(lotOf(currentLot)) || 'Pick a stage and the customer note is written for you.';
});
$('#btn-back').addEventListener('click', () => { renderRoute(); show('run'); });

$('#btn-done').addEventListener('click', async () => {
  const l = lotOf(currentLot);
  if (!l.done && !l.count && !confirm('No photos on this lot yet. Mark it done anyway?')) return;
  l.done = true;
  await queuePut({ id: run.date + '/' + l.lot + '/note', type: 'note', t: Date.now(), community: run.community, date: run.date, agent: l.agent, lot: l.lot, stage: (STAGES.find(s => s.id === l.stage) || {}).label || '', note: stageNote(l) });
  if (l.stage) { history[l.lot] = { date: run.date, stage: l.stage }; store.set('history', history); }
  saveRun();
  pump();
  const next = nextLot();
  if (next) openLot(next, 'find');
  else { renderRoute(); show('run'); }
});

// ---------- rapid camera ----------

let stream = null;
let tilt = 0;     // which way the phone is turned: 1 = top to the left, -1 = top to the right, 0 = upright
let sensed = false;  // the tilt sensor has answered this session
let flip = !!store.get('flip', false); // photographer said saved photos came out upside down
let lenses = [];                       // back cameras this phone offers: [{ id, label }]
let lensId = store.get('lens', '');    // the one in use, remembered between lots
const video = $('#cam-video');

/** Short button label for a back camera: iPhone names them "Back Ultra Wide Camera", "Back Camera"... */
function lensLabel(name) {
  if (/ultra/i.test(name)) return '.5';
  if (/tele|dual|triple|lidar|depth|desk/i.test(name)) return ''; // only the plain 1x and .5 lenses are offered
  return '1x';
}

async function findLenses() {
  const all = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
  const back = all.filter(d => /back|rear|environment/i.test(d.label));
  lenses = [];
  for (const d of back) {
    const label = lensLabel(d.label);
    if (label && !lenses.some(l => l.label === label)) lenses.push({ id: d.deviceId, label });
  }
  lenses.sort((a, b) => (a.label === '.5' ? 0 : 1) - (b.label === '.5' ? 0 : 1));
  const live = stream && stream.getVideoTracks()[0].getSettings().deviceId;
  $('#cam-lenses').innerHTML = lenses.length > 1 ? lenses.map(l => `<button data-lens="${esc(l.id)}" class="${l.id === (lensId || live) ? 'on' : ''}">${esc(l.label)}</button>`).join('') : '';
}

/** Turn the camera controls with the phone when the screen itself stays upright (rotation lock). */
function setTilt(t) {
  if (t === tilt) return;
  tilt = t;
  const sideways = window.innerHeight > window.innerWidth;
  $('#camera').classList.toggle('tilt-l', sideways && tilt === 1);
  $('#camera').classList.toggle('tilt-r', sideways && tilt === -1);
  $('#camera').dataset.tilt = tilt;
  showCamSize();
}

/**
 * Which way the phone is turned, from the tilt sensor. Held sideways, gamma sits right at its +90/-90 edge and
 * flips sign with the slightest tilt forward or back, while beta jumps by 180 at the same moment. Their product
 * cos(beta) x sin(gamma) is gravity across the phone and does not flip, so it says reliably which side is up.
 */
function onOrient(e) {
  if (e.gamma == null || e.beta == null) return;
  sensed = true;
  const rad = Math.PI / 180;
  const across = Math.cos(e.beta * rad) * Math.sin(e.gamma * rad); // + when the top of the phone points right
  const along = Math.sin(e.beta * rad);                              // big when the phone is upright
  if (across > .55) setTilt(-1);
  else if (across < -.55) setTilt(1);
  else if (Math.abs(along) > .75 && Math.abs(across) < .35) setTilt(0);
}

/** Backup reading from the accelerometer, only used when the tilt sensor gives nothing. */
function onMotion(e) {
  if (sensed) return;
  const g = e.accelerationIncludingGravity;
  if (!g || g.x == null || g.y == null) return;
  // iPhone reports gravity with the opposite sign to Android
  const sign = /iPhone|iPad|iPod/.test(navigator.userAgent) ? -1 : 1;
  const x = g.x * sign, y = g.y * sign;
  if (Math.abs(x) > Math.abs(y) + 1.5) setTilt(x > 0 ? 1 : -1);
  else if (Math.abs(y) > Math.abs(x) + 1.5) setTilt(0);
}

/**
 * The frame as it is saved. Photos are always landscape: a tall frame is turned on its side,
 * toward whichever way the phone is held (top to the left when the phone cannot tell). Flip reverses it.
 */
function uprightFrame(src, w, h) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  let turn = h > w ? (tilt || 1) : 0;
  if (turn && flip) turn = -turn;
  if (!turn) {
    c.width = w; c.height = h;
    ctx.drawImage(src, 0, 0, w, h);
  } else {
    c.width = h; c.height = w;
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(turn === 1 ? -Math.PI / 2 : Math.PI / 2);
    ctx.drawImage(src, -w / 2, -h / 2, w, h);
  }
  c.turned = !!turn;
  return c;
}

let camGen = 0; // bumped on every open and close, so a slow camera start never outlives a newer one

/**
 * Undo any page zoom. Turning the phone can leave iPhone zoomed in on the whole app (pinching used to be the only
 * way out); nudging the viewport setting makes it snap back to normal size.
 */
const viewportMeta = document.querySelector('meta[name=viewport]');
const viewportBase = viewportMeta ? viewportMeta.content : '';
function unzoom() {
  if (!viewportMeta) return;
  if (window.visualViewport && Math.abs(window.visualViewport.scale - 1) < 0.01) return;
  viewportMeta.content = viewportBase + ', minimum-scale=1';
  requestAnimationFrame(() => { viewportMeta.content = viewportBase; });
}

async function openCamera() {
  const gen = ++camGen;
  unzoom();
  // iPhone only shares tilt readings after a tap, and this runs straight from one: ask for both before anything waits
  if (window.DeviceOrientationEvent && DeviceOrientationEvent.requestPermission) DeviceOrientationEvent.requestPermission().catch(() => 'denied');
  if (window.DeviceMotionEvent && DeviceMotionEvent.requestPermission) DeviceMotionEvent.requestPermission().catch(() => 'denied');
  sensed = false;
  tilt = null;
  setTilt(window.innerHeight > window.innerWidth ? 1 : 0); // photos are landscape: start with the controls sideways
  window.addEventListener('deviceorientation', onOrient);
  window.addEventListener('devicemotion', onMotion);
  $('#camera').classList.remove('hide');
  $('#cam-count').textContent = lotOf(currentLot).count + ' saved';
  $('#cam-top').textContent = 'Lot ' + currentLot + ' · starting camera...';
  $('#cam-flip').classList.toggle('on', flip);
  $('#cam-flip').textContent = flip ? 'Flipped' : 'Flip';
  try {
    // a lower frame rate lets the camera keep the shutter open longer in dim light: brighter, cleaner frames
    const size = { width: { ideal: 4032 }, height: { ideal: 3024 }, frameRate: { ideal: 24, max: 30 } };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: Object.assign(lensId ? { deviceId: { exact: lensId } } : { facingMode: { ideal: 'environment' } }, size) });
    } catch (e) {
      if (!lensId) throw e;
      lensId = ''; // the remembered lens is gone: fall back to the default back camera
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: Object.assign({ facingMode: { ideal: 'environment' } }, size) });
    }
    if (gen !== camGen) { stopStream(stream); return; } // closed, or another lens picked, while this one started
    await findLenses().catch(() => {});
    if (gen !== camGen) return;
    // the phone's default back camera can be a combined "Auto" one: use the plain 1x lens instead
    const live = stream.getVideoTracks()[0].getSettings().deviceId;
    const one = lenses.find(l => l.label === '1x');
    if (one && live && !lenses.some(l => l.id === live) && !openCamera.swapping) {
      lensId = one.id;
      store.set('lens', lensId);
      stopStream(stream);
      stream = null;
      openCamera.swapping = true; // only once: if the phone will not give the 1x lens, keep what it gives
      try { return await openCamera(); } finally { openCamera.swapping = false; }
    }
    video.srcObject = stream;
    video.play().catch(() => {});
    if (!video.videoWidth) await new Promise(r => video.addEventListener('loadedmetadata', r, { once: true }));
    await sharpen(stream.getVideoTracks()[0]);
    if (gen !== camGen) return;
    setupTorch(stream.getVideoTracks()[0]);
    showCamSize();
  } catch (e) {
    if (gen !== camGen) return;
    closeCamera();
    alert('The camera would not start (' + e.message + '). Use "Add from library" instead.');
  }
}

/** Push the camera to the largest picture size it offers. */
async function sharpen(track) {
  try {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (!caps.width || !caps.height) return;
    const before = video.videoWidth * video.videoHeight;
    await track.applyConstraints({ width: { ideal: caps.width.max }, height: { ideal: caps.height.max } });
    // give the new size a moment to reach the preview
    for (let i = 0; i < 10 && video.videoWidth * video.videoHeight === before; i++) await sleep(100);
  } catch (e) { /* the camera keeps the size it started with */ }
}

function showCamSize() {
  if (!video.videoWidth) return;
  const mp = (video.videoWidth * video.videoHeight / 1e6).toFixed(1);
  $('#cam-top').textContent = 'Lot ' + currentLot + ' · ' + mp + ' MP · saved landscape';
}
$('#cam-flip').addEventListener('click', () => {
  flip = !flip;
  store.set('flip', flip);
  $('#cam-flip').classList.toggle('on', flip);
  $('#cam-flip').textContent = flip ? 'Flipped' : 'Flip';
});
video.addEventListener('resize', () => { if (stream) showCamSize(); });
window.addEventListener('resize', () => { if (stream) { const t = tilt; tilt = null; setTilt(t); unzoom(); } });
window.addEventListener('orientationchange', () => setTimeout(unzoom, 350));
// no pinch-zooming the page while the camera is up (it only ever zoomed the app, never the photo)
['gesturestart', 'gesturechange'].forEach(ev => $('#camera').addEventListener(ev, e => e.preventDefault()));

function stopStream(s) { if (s) s.getTracks().forEach(t => t.stop()); }

function closeCamera() {
  camGen++;
  window.removeEventListener('deviceorientation', onOrient);
  window.removeEventListener('devicemotion', onMotion);
  stopStream(stream);
  stream = null;
  video.srcObject = null;
  $('#camera').classList.add('hide');
  renderLot();
  pump();
}

$('#cam-shutter').addEventListener('click', async () => {
  if (!video.videoWidth) return;
  // grab the frame first so the photo is the moment of the tap, turned level with the ground
  const c = uprightFrame(video, video.videoWidth, video.videoHeight);
  const flash = $('#cam-flash');
  flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
  let blob = null;
  // phones that offer a true still-photo capture (not iPhone, today) use it for full sensor quality
  if (window.ImageCapture && stream) {
    try {
      // a full-quality still, turned to match what the photographer saw: landscape, sky up
      blob = await new ImageCapture(stream.getVideoTracks()[0]).takePhoto();
      blob = await bakeUpright(blob, c.width > c.height);
    } catch (err) { blob = null; }
  }
  if (!blob) blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.97));
  await queuePhoto(blob, 'jpg', c);
  $('#cam-count').textContent = lotOf(currentLot).count + ' saved';
});
$('#cam-close').addEventListener('click', closeCamera);

/** The flashlight, where the phone lets a web page use it. */
let torchOn = false;
function setupTorch(track) {
  let caps = {};
  try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { /* none */ }
  torchOn = false;
  $('#cam-torch').classList.toggle('hide', !caps.torch);
  $('#cam-torch').classList.remove('on');
  $('#cam-torch').setAttribute('aria-pressed', 'false');
}
$('#cam-torch').addEventListener('click', async () => {
  if (!stream) return;
  try {
    await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: !torchOn }] });
    torchOn = !torchOn;
    $('#cam-torch').classList.toggle('on', torchOn);
    $('#cam-torch').setAttribute('aria-pressed', String(torchOn));
  } catch (e) {
    $('#cam-torch').classList.add('hide');
  }
});
$('#cam-lenses').addEventListener('click', e => {
  if (!e.target.dataset.lens) return;
  lensId = e.target.dataset.lens;
  store.set('lens', lensId);
  stopStream(stream);
  stream = null;
  openCamera();
});

// ---------- map ----------

const ZOOM_MAX = 24;
const polyline = (flat, color, width) => `<polyline points="${flat.join(' ')}" stroke="${color}" stroke-width="${width}"/>`;

/** Resize the map keeping the given screen point (relative to the map box) still. Pins keep their size. */
function setZoom(z, fx, fy) {
  const inner = $('#mapinner'), wrap = $('#mapwrap');
  z = Math.max(1, Math.min(ZOOM_MAX, z));
  const k = z / zoom;
  if (fx == null) { fx = wrap.clientWidth / 2; fy = wrap.clientHeight / 2; }
  const sx = (wrap.scrollLeft + fx) * k - fx, sy = (wrap.scrollTop + fy) * k - fy;
  zoom = z;
  inner.style.width = Math.round(wrap.clientWidth * zoom) + 'px';
  // zoomed out, stops are plain dots; zoomed in, small numbered pins that stay the same size as the map grows
  inner.classList.toggle('far', zoom < 2.5);
  inner.style.setProperty('--pin', zoom < 2.5 ? '6px' : '11px');
  wrap.scrollLeft = sx;
  wrap.scrollTop = sy;
}

function centerOn(lot) {
  if (!master.lots[lot]) return;
  const inner = $('#mapinner'), wrap = $('#mapwrap');
  const [x, y] = master.lots[lot];
  const w = inner.clientWidth, h = w * master.image.h / master.image.w;
  wrap.scrollLeft = x / master.image.w * w - wrap.clientWidth / 2;
  wrap.scrollTop = y / master.image.h * h - wrap.clientHeight / 2;
}

/** What the map shows: the run in progress, or the past run being looked at. */
function mapRun() {
  if (run && run.phase === 'route') return { lots: run.lots, order: run.order, paths: run.paths, isDone: n => lotOf(n).done, live: true };
  if (past) return { lots: past.lots, order: past.order, paths: past.paths, isDone: n => !!(pastLot(n) && pastLot(n).files.length), live: false };
  return null;
}

/** Keep the blue dot on the big map following you, without redrawing the map. */
function moveMapDot() {
  const dot = $('#mapinner .me');
  if (!dot) return;
  const me = myMapPoint();
  dot.classList.toggle('hide', !me);
  if (!me) return;
  dot.style.left = (me[0] / master.image.w * 100).toFixed(2) + '%';
  dot.style.top = (me[1] / master.image.h * 100).toFixed(2) + '%';
}

function renderMap(center) {
  const inner = $('#mapinner');
  const R = mapRun();
  const next = R && R.live ? nextLot() : null;
  const pins = !R ? '' : R.lots.filter(l => master.lots[l.lot]).map(l => {
    const [x, y] = master.lots[l.lot];
    const order = R.order.indexOf(l.lot) + 1;
    l = Object.assign({}, l, { done: R.isDone(l.lot) });
    return `<div class="pin ${l.done ? 'done' : ''} ${l.lot === next ? 'next' : ''}" data-lot="${l.lot}"
      style="left:${(x / master.image.w * 100).toFixed(2)}%;top:${(y / master.image.h * 100).toFixed(2)}%;background:${esc(agentColor(l.agent))}">${order || ''}</div>`;
  }).join('');
  const me = myMapPoint();
  const meDot = `<div class="me ${me ? '' : 'hide'}" style="left:${me ? (me[0] / master.image.w * 100).toFixed(2) : 0}%;top:${me ? (me[1] / master.image.h * 100).toFixed(2) : 0}%"></div>`;
  // the drive along the roads: gray where you have been, blue for what is left
  let line = '';
  if (R && R.paths) {
    const legs = R.order.filter(n => R.paths[n]);
    const draw = (done, color) => legs.filter(n => R.isDone(n) === done).map(n => polyline(R.paths[n], '#fff', 5) + polyline(R.paths[n], color, 3)).join('');
    line = `<svg class="routeline" viewBox="0 0 ${master.image.w} ${master.image.h}" preserveAspectRatio="none">${draw(true, '#7b8794')}${draw(false, '#1a73e8')}</svg>`;
  }
  inner.innerHTML = '<img src="map.jpg" alt="Verdana Village site map">' + line + pins + meDot;
  setZoom(zoom);
  if (center) centerOn(next || (R && R.order[0]));
}
$('#zoom-in').addEventListener('click', () => setZoom(zoom * 1.6));
$('#zoom-out').addEventListener('click', () => setZoom(zoom / 1.6));
$('#zoom-next').addEventListener('click', () => { setZoom(Math.max(zoom, 6)); const R = mapRun(); centerOn(R && R.live ? nextLot() : R && R.order[0]); });
$('#mapinner').addEventListener('click', e => {
  if (!e.target.dataset.lot) return;
  const n = Number(e.target.dataset.lot);
  if (run && run.phase === 'route') openLot(n);
  else if (past) { pastOpen = n; show('run'); renderPast(); const row = document.querySelector('[data-past="' + n + '"]'); if (row) row.scrollIntoView({ block: 'center' }); }
});

// pinch to zoom the map itself (not the page), so pins and the route line stay thin
(function () {
  const wrap = $('#mapwrap');
  let startDist = 0, startZoom = 1;
  const spread = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  wrap.addEventListener('touchstart', e => { if (e.touches.length === 2) { startDist = spread(e.touches); startZoom = zoom; } }, { passive: true });
  wrap.addEventListener('touchmove', e => {
    if (e.touches.length !== 2 || !startDist) return;
    e.preventDefault();
    const box = wrap.getBoundingClientRect();
    setZoom(startZoom * spread(e.touches) / startDist, (e.touches[0].clientX + e.touches[1].clientX) / 2 - box.left, (e.touches[0].clientY + e.touches[1].clientY) / 2 - box.top);
  }, { passive: false });
  wrap.addEventListener('touchend', e => { if (e.touches.length < 2) startDist = 0; });
  // iPhone would otherwise zoom the whole page
  ['gesturestart', 'gesturechange'].forEach(ev => wrap.addEventListener(ev, e => e.preventDefault()));
})();

// ---------- settings ----------

function renderSettings() {
  $('#set-url').value = settings.url;
  $('#set-token').value = settings.token;
  $('#set-expire').value = settings.expireDays;
  $('#set-next').value = settings.nextRun || '';
  $('#set-pass').value = settings.passcode || '';
  $('#agent-list').innerHTML = agents.map((a, i) => `
    <div class="card">
      <div class="agent-row">
        <input type="color" data-i="${i}" data-f="color" value="${esc(a.color)}" aria-label="Star color">
        <input type="text" data-i="${i}" data-f="name" value="${esc(a.name)}" placeholder="Name on the map legend">
        <button class="small ghost" data-i="${i}" data-f="del">Remove</button>
      </div>
      <input type="email" data-i="${i}" data-f="email" value="${esc(a.email)}" placeholder="Email address" style="margin-top:10px">
    </div>`).join('');
  queueAll().then(items => {
    $('#diag').innerHTML = [
      ['App version', VERSION],
      ['Google', settings.url ? 'connected' : 'not set up yet'],
      ['Waiting to send', items.partial ? 'could not read phone storage just now (nothing is deleted; reopen the app)' : items.filter(i => i.type === 'photo').length + ' photos, ' + items.filter(i => i.type === 'note').length + ' notes' + (memQueue.length ? ' (' + memQueue.length + ' held in memory only: keep the app open)' : '')],
      ['Google storage', settings.storage && settings.storage.limit ? GB(settings.storage.used) + ' of ' + GB(settings.storage.limit) + ' used' + (settings.storage.trash ? ', ' + GB(settings.storage.trash) + ' in the trash' : '') : 'update the Google script to see this'],
      ['Old runs', !settings.storage ? '-' : settings.storage.purge ? 'deleted for good after ' + settings.expireDays + ' days' : 'moved to the Drive trash (turn on the Drive service in the script to delete them for good)'],
      ['Last delivered', delivery.lastOk || 'nothing yet'],
      ['Last problem', delivery.lastError || 'none'],
    ].map(([k, v]) => '<b>' + esc(k) + ':</b> ' + esc(v)).join('<br>');
  });
  $('#restore-box').classList.toggle('hide', !settings.token);
  $('#portal-links').innerHTML = !settings.url ? ''
    : settings.teamKey && settings.backend >= 3 ? '<h3 class="section">Agents\' page</h3>' +
      `<div class="card team-link"><div class="grow"><b>One link for the whole team</b><div class="muted">They click their own name. It is the link in the "photos are complete" email.${settings.passcode ? '<br>Passcode: <b style="color:#fff">' + esc(settings.passcode) + '</b> (send it to them separately)' : ''}</div></div><button class="small" data-link="${esc(teamLink())}">Copy</button><a class="btn small" href="${esc(teamLink())}" target="_blank" rel="noopener">Open</a></div>`
    : '<div class="notice">The Google script needs updating before the agents\' page works: paste the new Code.gs, then Deploy, Manage deployments, Edit, New version. Then press Save and connect again.</div>';
}
const teamLink = () => new URL('team.html', location.href).href + '?u=' + encodeURIComponent(settings.url) + '&k=' + settings.teamKey;

$('#agent-list').addEventListener('change', e => {
  const i = e.target.dataset.i, f = e.target.dataset.f;
  if (i != null && f !== 'del') agents[i][f] = e.target.value.trim();
});
$('#agent-list').addEventListener('click', e => {
  if (e.target.dataset.f !== 'del') return;
  agents.splice(e.target.dataset.i, 1);
  renderSettings();
});
$('#btn-add-agent').addEventListener('click', () => { agents.push({ name: '', color: '#47d45a', email: '' }); renderSettings(); });
$('#portal-links').addEventListener('click', async e => {
  if (!e.target.dataset.link) return;
  await navigator.clipboard.writeText(e.target.dataset.link);
  e.target.textContent = 'Copied';
});

/** Push agents, expiry and the next run date to Google, and learn the team link and script version. */
/**
 * A phone that has just been set up (or forgot everything) takes the agents, emails, passcode, next run date and
 * expiry from Google instead of sending its blank defaults, which would erase them.
 */
async function adoptServer() {
  const out = await api('ping', {});
  if (out.agents && out.agents.length) { agents = out.agents; store.set('agents', agents); }
  settings.passcode = out.passcode || '';
  settings.passSet = false;
  if (out.expireDays) settings.expireDays = out.expireDays;
  if (out.nextRun && out.nextRun >= today()) settings.nextRun = out.nextRun;
  settings.teamKey = out.teamKey || '';
  settings.backend = out.version || 1;
  settings.adopted = true;
  noteStorage(out.storage);
  store.set('settings', settings);
}

async function syncConfig() {
  if (!settings.adopted) return adoptServer();
  const body = { agents: agents, expireDays: settings.expireDays, nextRun: settings.nextRun || '' };
  if (settings.passSet) body.passcode = settings.passcode || ''; // only once it has been typed on this phone
  const out = await api('saveAgents', body);
  if ('passcode' in out) settings.passcode = out.passcode;
  agents = out.agents;
  store.set('agents', agents);
  settings.teamKey = out.teamKey || '';
  settings.backend = out.version || 1;
  noteStorage(out.storage);
  store.set('settings', settings);
}

const GB = n => (n / 1073741824).toFixed(1) + ' GB';
/** Remember how full Google storage is, and warn once a day when it is nearly full, before photos start waiting. */
function noteStorage(s) {
  if (!s || !s.limit) return;
  settings.storage = s;
  store.set('settings', settings);
  const pct = s.used / s.limit;
  if (pct < 0.9 || settings.storageWarned === today()) return;
  settings.storageWarned = today();
  store.set('settings', settings);
  setTimeout(() => alert('Your Google storage is ' + Math.round(pct * 100) + '% full (' + GB(s.used) + ' of ' + GB(s.limit) + ').' +
    (s.trash > 0.2 * 1073741824 ? ' ' + GB(s.trash) + ' of that is in the Drive trash: emptying it frees the space.' : '') +
    ' When it is full, Google refuses new photos (they wait safely on this phone until there is room).'), 400);
}

// ---------- fix orientation of photos already in Drive ----------

const turns = {};                                  // file id -> 90, 180 or 270 (degrees clockwise)
const NEXT_TURN = { undefined: 180, 180: 90, 90: 270, 270: undefined };
const turnLabel = { 90: 'quarter turn right', 180: 'flip upside down', 270: 'quarter turn left' };

async function openFixer(date) {
  show('fix');
  $('#fix-msg').textContent = 'Loading your photos...';
  $('#fix-list').innerHTML = '';
  if ((settings.backend || 0) < 8) { $('#fix-msg').textContent = 'Update the Google script first (paste the new Code.gs and deploy a new version), then press Save and connect.'; return; }
  try {
    const out = await api('listRun', { community: COMMUNITY, date: date || (run && run.date) || '' });
    $('#fix-date').innerHTML = out.dates.map(d => `<option value="${d}" ${d === out.date ? 'selected' : ''}>${esc(niceDate(d))}</option>`).join('');
    const total = out.lots.reduce((n, l) => n + l.files.length, 0);
    $('#fix-msg').textContent = total ? total + ' photos in ' + out.lots.length + (out.lots.length === 1 ? ' lot' : ' lots') + '. Tap the ones that need turning.' : 'No photos in this run.';
    $('#fix-list').innerHTML = out.lots.map(l => `
      <div class="card fix-lot"><div class="row"><b>Lot ${esc(l.lot)}</b><span class="dot" style="background:${esc(agentColor(l.agent))}"></span><span class="muted">${esc(l.agent)}</span></div>
        <div class="fix-grid">${l.files.map(f => `<button class="fix-shot" data-id="${esc(f.id)}" aria-label="${esc(f.name)}"><img loading="lazy" alt="" src="https://drive.google.com/thumbnail?id=${encodeURIComponent(f.id)}&sz=w300"><b></b></button>`).join('')}</div></div>`).join('');
    renderTurns();
  } catch (e) {
    $('#fix-msg').textContent = 'Could not load the photos: ' + e.message;
  }
}

function renderTurns() {
  document.querySelectorAll('.fix-shot').forEach(btn => {
    const t = turns[btn.dataset.id];
    btn.classList.toggle('on', !!t);
    btn.querySelector('img').style.transform = t ? 'rotate(' + t + 'deg)' : '';
    btn.querySelector('b').textContent = t ? (t === 180 ? '180°' : t === 90 ? '↻ 90°' : '↺ 90°') : '';
    btn.title = t ? turnLabel[t] : '';
  });
  const n = Object.keys(turns).length;
  $('#fix-go').disabled = !n;
  $('#fix-go').textContent = 'Fix ' + n + ' photo' + (n === 1 ? '' : 's');
}

$('#btn-fixer').addEventListener('click', () => openFixer());
$('#fix-back').addEventListener('click', () => show('settings'));
$('#fix-date').addEventListener('change', e => { Object.keys(turns).forEach(k => delete turns[k]); openFixer(e.target.value); });
$('#fix-list').addEventListener('click', e => {
  const btn = e.target.closest('.fix-shot');
  if (!btn || btn.disabled) return;
  const next = NEXT_TURN[turns[btn.dataset.id]];
  if (next) turns[btn.dataset.id] = next; else delete turns[btn.dataset.id];
  renderTurns();
});

/** Turn one photo's pixels by a quarter-turn multiple and return it as a JPEG. */
async function turnPhoto(b64, mime, deg) {
  const img = new Image();
  img.src = 'data:' + (mime || 'image/jpeg') + ';base64,' + b64;
  await img.decode();
  const w = img.naturalWidth, h = img.naturalHeight, side = deg !== 180;
  const c = document.createElement('canvas');
  c.width = side ? h : w; c.height = side ? w : h;
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.drawImage(img, -w / 2, -h / 2);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
  if (!blob) throw new Error('could not turn the photo');
  return toBase64(blob);
}

$('#fix-go').addEventListener('click', async () => {
  const ids = Object.keys(turns);
  if (!ids.length || !confirm('Turn ' + ids.length + ' photo' + (ids.length === 1 ? '' : 's') + '? Each original goes to Drive\'s trash once its straightened copy is saved, so it can be restored for 30 days.')) return;
  $('#fix-go').disabled = true;
  keepAwake(true);
  let done = 0;
  const failed = [];
  for (const id of ids) {
    const btn = document.querySelector('.fix-shot[data-id="' + CSS.escape(id) + '"]');
    $('#fix-go').textContent = 'Fixing ' + (done + failed.length + 1) + ' of ' + ids.length + '... keep this screen open';
    try {
      const photo = await api('getPhoto', { id: id });
      const data = await turnPhoto(photo.data, photo.mime, turns[id]);
      const out = await api('replacePhoto', { id: id, data: data, mime: 'image/jpeg' });
      delete turns[id];
      done++;
      if (btn) {
        btn.dataset.id = out.id;
        btn.disabled = true;
        btn.classList.add('fixed');
        btn.querySelector('img').style.transform = '';
        btn.querySelector('img').src = 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(out.id) + '&sz=w300';
        btn.querySelector('b').textContent = '✓';
      }
    } catch (e) {
      failed.push(e.message);
    }
  }
  keepAwake(false);
  renderTurns();
  $('#fix-msg').textContent = done + ' photo' + (done === 1 ? '' : 's') + ' fixed.' + (failed.length ? ' ' + failed.length + (failed.length === 1 ? ' could not be fixed and was' : ' could not be fixed and were') + ' left exactly as before (' + failed[0] + '). They are still selected: press Fix again to retry.' : ' The agents see them straight on their next refresh.');
});

$('#btn-restore').addEventListener('click', async () => {
  const link = location.origin + location.pathname + '#restore=' + encodeURIComponent(settings.token);
  try { await navigator.clipboard.writeText(link); $('#btn-restore').textContent = 'Copied. Paste it into Apple Notes'; }
  catch (e) { prompt('Copy this link and keep it somewhere private:', link); }
});

$('#btn-wipe').addEventListener('click', async () => {
  if (!confirm('Delete every photo run from Google Drive and clear this phone? Your agents, links and settings stay. This cannot be undone.')) return;
  if (!confirm('Really delete all photos and runs?')) return;
  try {
    const out = settings.url ? await api('wipe', {}) : { runs: 0 };
    run = null; saveRun();
    history = {}; store.set('history', history);
    delivery = { lastOk: '', lastError: '' }; store.set('delivery', delivery);
    memQueue.length = 0;
    try { await tx(['queue', 'bufs'], 'readwrite', (q, b) => { b.clear(); return q.clear(); }); } catch (e) { /* nothing stored */ }
    alert('Done. ' + out.runs + ' photo run' + (out.runs === 1 ? '' : 's') + ' removed from Google Drive. You are starting fresh.');
    renderSettings(); renderRun(); setStatus('Connected.');
  } catch (e) {
    alert(/Unknown action/.test(e.message) ? 'The Google script needs updating first (paste the new Code.gs and deploy a new version).' : 'Could not wipe: ' + e.message);
  }
});

$('#btn-save').addEventListener('click', async () => {
  const typedPass = $('#set-pass').value.trim();
  const fresh = !settings.adopted;
  settings = Object.assign(settings, { url: $('#set-url').value.trim() || DEFAULT_URL, token: $('#set-token').value.trim() });
  if (!fresh) {
    // only what was changed here is sent; a passcode is sent only when it was actually edited
    Object.assign(settings, { expireDays: Number($('#set-expire').value) || 13, nextRun: $('#set-next').value || '' });
    if (typedPass !== (settings.passcode || '')) { settings.passcode = typedPass; settings.passSet = true; }
  }
  store.set('settings', settings);
  store.set('agents', agents);
  const msg = $('#set-msg');
  msg.textContent = 'Connecting...';
  try {
    await syncConfig();
    if (fresh) await syncConfig(); // first connect loads from Google; this second pass only rolls the date if needed
    msg.textContent = fresh ? 'Connected. Your agents, emails and passcode were loaded from Google.' : 'Connected.';
    setStatus('Connected.');
    renderSettings();
    pump();
    autoRoute();
  } catch (e) {
    msg.textContent = 'Could not connect: ' + e.message;
  }
});

// ---------- updates ----------

/** Phones hold on to old copies of the app. If a newer one is published, load it now. */
async function checkUpdate() {
  try {
    const latest = Number(await (await fetch('version.txt?t=' + Date.now(), { cache: 'no-store' })).text());
    if (!(latest > VERSION) || sessionStorage.getItem('updatedTo') === String(latest)) return;
    sessionStorage.setItem('updatedTo', String(latest));
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
    location.replace('./?v=' + latest);
  } catch (e) { /* offline: keep running what we have */ }
}
checkUpdate();
document.addEventListener('visibilitychange', () => { if (!document.hidden && !stream) checkUpdate(); });

// ---------- start ----------

// ask the phone to keep queued photos even when it is short of space
try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) { /* best effort */ }

fetch('lots.json').then(r => r.json()).then(async m => {
  master = m;
  await reconcile();
  renderRun();
  // a next-run date that has passed moves forward two weeks at a time, so the agents' page and run-day lock stay right
  if (settings.nextRun && settings.nextRun < today()) {
    const d = new Date(settings.nextRun + 'T12:00:00');
    while (d.toISOString().slice(0, 10) < today()) d.setDate(d.getDate() + 14);
    settings.nextRun = d.toISOString().slice(0, 10);
    store.set('settings', settings);
  }
  if (settings.url) { setStatus('Connected.'); pump(); syncConfig().catch(() => {}).then(autoRoute); }
  else show('settings');
  if (run && run.phase === 'route') startGps();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
