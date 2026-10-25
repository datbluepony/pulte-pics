// Usage: node tools/test-backend.js
// Runs apps-script/Code.gs in Node against in-memory stand-ins for Drive, properties, cache, lock and mail.
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

let nextId = 1;
class File {
  constructor(name, parent, blob) { this.id = 'file' + nextId++; this.name = name; this.parent = parent; this.trashed = false; this.blob = blob; }
  getId() { return this.id; } getName() { return this.name; } isTrashed() { return this.trashed || this.parent.isTrashed(); }
  setTrashed(t) { this.trashed = t; } getMimeType() { return this.blob.mime; }
  getBlob() { const b = this.blob; return { getBytes: () => b.bytes, getContentType: () => b.mime }; }
  getParents() { return iter([this.parent]); } getSize() { return this.blob.bytes.length; }
}
class Folder {
  constructor(name, parent) { this.id = 'folder' + nextId++; this.name = name; this.parent = parent; this.kids = []; this.files = []; this.desc = ''; this.trashed = false; this.sharing = null; }
  getId() { return this.id; } getName() { return this.name; } getUrl() { return 'https://drive/' + this.id; }
  isTrashed() { return this.trashed || (this.parent ? this.parent.isTrashed() : false); }
  setTrashed(t) { this.trashed = t; }
  getDescription() { return this.desc; } setDescription(d) { this.desc = d; }
  setSharing(a, p) { this.sharing = [a, p]; }
  getParents() { return iter(this.parent ? [this.parent] : []); }
  createFolder(n) { const f = new Folder(n, this); this.kids.push(f); folders[f.id] = f; return f; }
  createFile(blob) { const f = new File(blob.name, this, blob); this.files.push(f); files[f.id] = f; return f; }
  getFolders() { return iter(this.kids.filter(k => !k.trashed)); }
  searchFolders(q) { if (q !== 'trashed = true') throw new Error('query not supported here'); return iter(this.kids.filter(k => k.trashed)); }
  getFoldersByName(n) { return iter(this.kids.filter(k => k.name === n && !k.trashed)); }
  getFiles() { return iter(this.files.filter(k => !k.trashed)); }
  getFilesByName(n) { return iter(this.files.filter(k => k.name === n && !k.trashed)); }
}
const iter = arr => { let i = 0; return { hasNext: () => i < arr.length, next: () => arr[i++] }; };
const folders = {}, files = {};
const props = {};
const cache = {};
const mail = [];
const ctx = {
  PropertiesService: { getScriptProperties: () => ({
    getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); },
    deleteProperty: k => { delete props[k]; }, getProperties: () => Object.assign({}, props) }) },
  CacheService: { getScriptCache: () => ({ get: k => cache[k] || null, put: (k, v) => { cache[k] = v; } }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  DriveApp: {
    createFolder: n => { const f = new Folder(n, null); folders[f.id] = f; return f; },
    getFolderById: id => { if (!folders[id]) throw new Error('no folder'); return folders[id]; },
    getFileById: id => { if (!files[id]) throw new Error('no file'); return files[id]; },
    Access: { ANYONE_WITH_LINK: 'link' }, Permission: { VIEW: 'view' },
    getStorageUsed: () => 9e9, getStorageLimit: () => 15e9,
  },
  Utilities: {
    getUuid: () => 'u' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2),
    base64Decode: d => Buffer.from(d, 'base64'),
    newBlob: (bytes, mime, name) => ({ bytes, mime, name }),
    zip: (blobs, name) => ({ bytes: Buffer.concat(blobs.map(b => b.getBytes ? b.getBytes() : b.bytes)), mime: 'application/zip', name }),
    base64Encode: b => Buffer.from(b).toString('base64'),
    formatDate: (d, tz, fmt) => {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(d);
      const get = t => parts.find(x => x.type === t).value;
      if (fmt === 'u') return String(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1);
      return get('year') + '-' + get('month') + '-' + get('day');
    },
  },
  Session: { getScriptTimeZone: () => 'America/New_York' },
  MailApp: { sendEmail: m => mail.push(m), getRemainingDailyQuota: () => 100 },
  ScriptApp: { getProjectTriggers: () => [], newTrigger: () => ({ timeBased: () => ({ everyDays: () => ({ atHour: () => ({ create() {} }) }) }) }) },
  ContentService: { createTextOutput: t => ({ text: t, setMimeType() { return this; } }), MimeType: { JSON: 'json' } },
  Logger: { log() {} },
  console,
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(require('path').join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8'), ctx);

const post = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).text);
ctx.setup();
const token = props.OWNER_TOKEN;
const own = (action, b) => post(Object.assign({ action, token }, b));
const C = 'Verdana Village';
const jpg = Buffer.from('fake-jpeg').toString('base64');

// connect with three agents
let r = own('saveAgents', { agents: [{ name: 'Justin', color: '#46b1e1', email: 'j@x' }, { name: 'Gita', color: '#f2cfee', email: '' }, { name: 'Derek', color: '#ffff00', email: 'd@x' }], expireDays: 13, nextRun: '2026-10-25' });
assert(r.ok && r.version >= 12 && r.teamKey, 'saveAgents');
const key = r.teamKey;
const team = (action, b) => post(Object.assign({ action, key }, b));
assert.strictEqual(post({ action: 'ping', token: 'wrong' }).ok, false, 'wrong token rejected');
assert.strictEqual(team('teamView', {}).run, null, 'empty before any run');

// run 1 (Sep 27): plan, photos, notes, finish
own('plan', { community: C, date: '2026-09-27', lots: [{ lot: 2096, agent: 'Gita' }, { lot: 30, agent: 'Derek' }] });
own('upload', { community: C, date: '2026-09-27', agent: 'Gita', lot: 2096, name: 'Lot 2096 - 01.jpg', mime: 'image/jpeg', data: jpg });
own('note', { community: C, date: '2026-09-27', agent: 'Gita', lot: 2096, stage: 'Foundation', note: 'The foundation has been poured.' });
own('upload', { community: C, date: '2026-09-27', agent: 'Derek', lot: 30, name: 'Lot 30 - 01.jpg', mime: 'image/jpeg', data: jpg });
own('note', { community: C, date: '2026-09-27', agent: 'Derek', lot: 30, stage: 'Roof on', note: 'Roof on.' });
r = team('teamView', {});
assert.strictEqual(r.run.date, '2026-09-27');
assert.strictEqual(r.run.inProgress, true, 'unfinished run is in progress');
r = own('notify', { community: C, date: '2026-09-27', portal: 'https://site/team.html', backend: 'https://script.google.com/x' });
assert.deepStrictEqual(r.sent.map(x => x.split(' ')[0]).sort(), ['Derek'], 'only agents with email and lots are emailed');
assert(r.skipped[0].startsWith('Gita'), 'Gita skipped for no email');
assert(mail[0].htmlBody.includes('k=' + key), 'email carries the team link');

// run 2 (Oct 11): Gita's 2096 moves up, 2109 is new; duplicate upload; delete a wrong photo
own('plan', { community: C, date: '2026-10-11', lots: [{ lot: 2096, agent: 'Gita' }, { lot: 2109, agent: 'Gita' }, { lot: 30, agent: 'Derek' }] });
let up1 = own('upload', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096, name: 'Lot 2096 - 01.jpg', mime: 'image/jpeg', data: jpg });
const dup = own('upload', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096, name: 'Lot 2096 - 01.jpg', mime: 'image/jpeg', data: jpg });
assert(dup.duplicate && dup.id === up1.id, 'same file name is not stored twice');
const wrong = own('upload', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096, name: 'Lot 2096 - 02.jpg', mime: 'image/jpeg', data: jpg });
own('note', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096, stage: 'Walls going up', note: 'Walls.' });

// while run 2 is in progress the page shows run 1, and offers run 2
r = team('teamView', {});
assert.strictEqual(r.run.date, '2026-09-27', 'last finished run shown while the new one is in progress');
assert(r.runs.some(x => x.date === '2026-10-11' && x.inProgress));
r = team('teamView', { date: '2026-10-11' });
let gita = r.run.agents.find(a => a.name === 'Gita');
assert.strictEqual(gita.lots.find(l => l.lot === '2096').files.length, 2);
assert.strictEqual(r.run.planned, 3); assert.strictEqual(r.run.shot, 1);

// cache: same answer twice, then a change makes it rebuild
const before = JSON.stringify(team('teamView', { date: '2026-10-11' }));
assert.strictEqual(before, JSON.stringify(r), 'cached copy matches');
own('deletePhoto', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096, id: wrong.id });
assert(files[wrong.id].trashed, 'wrong photo trashed');
r = team('teamView', { date: '2026-10-11' });
gita = r.run.agents.find(a => a.name === 'Gita');
const l2096 = gita.lots.find(l => l.lot === '2096');
assert.strictEqual(l2096.files.length, 1, 'deleted photo gone from the page right away');
assert.strictEqual(l2096.prevStage, 'Foundation', 'previous stage known');
assert.strictEqual(l2096.stage, 'Walls going up');
const l2109 = gita.lots.find(l => l.lot === '2109');
assert(l2109.pending && l2109.isNew, '2109 is pending and new this run');
assert.strictEqual(r.run.agents.find(a => a.name === 'Derek').lots.find(l => l.lot === '30').isNew, false);

// Derek's lot 1732: three photos sent two at a time. Drive can hand the second upload a stale copy of the
// lot's photo list, so the list ends up one short; and two uploads at once could make two "Lot 1732" folders.
const shots = [1, 2, 3].map(n => own('upload', { community: C, date: '2026-10-11', agent: 'Derek', lot: 1732, name: 'Lot 1732 - 0' + n + '.jpg', mime: 'image/jpeg', data: jpg }));
assert(shots.every(x => x.ok && x.id), 'three photos stored');
const derekDate = Object.values(folders).find(f => f.name === '2026-10-11' && !f.trashed);
const derekFolder = derekDate.kids.find(k => k.name === 'Derek');
const lot1732 = derekFolder.kids.find(k => k.name === 'Lot 1732');
const meta = JSON.parse(lot1732.desc); meta.files = meta.files.slice(0, 2); lot1732.desc = JSON.stringify(meta); // the lost entry
ctx.changed_();
let d1732 = team('teamView', { date: '2026-10-11' }).run.agents.find(a => a.name === 'Derek').lots.filter(l => l.lot === '1732');
assert.strictEqual(d1732.length, 1, 'one card for lot 1732');
assert.strictEqual(d1732[0].files.length, 3, 'all three photos show even when the photo list lost one');
const twin = derekFolder.createFolder('Lot 1732');
twin.createFile({ name: 'Lot 1732 - 04.jpg', mime: 'image/jpeg', bytes: Buffer.from('x') });
ctx.changed_();
d1732 = team('teamView', { date: '2026-10-11' }).run.agents.find(a => a.name === 'Derek').lots.filter(l => l.lot === '1732');
assert.strictEqual(d1732.length, 1, 'a duplicate lot folder is merged into one card');
assert.strictEqual(d1732[0].files.length, 4, 'photos from both copies show');
r = team('markSent', { community: C, date: '2026-10-11', agent: 'Derek', lot: 1732, sent: true });
assert(JSON.parse(twin.desc).sent && JSON.parse(lot1732.desc).sent, 'sent tick reaches both copies');
const z = team('zip', { community: C, date: '2026-10-11', agent: 'Derek', lot: 1732 });
assert(files[z.id].name.includes('4 photos'), 'zip has every photo');
// a second upload to a lot that was just made reuses the same folder
const before1801 = derekFolder.kids.length;
own('upload', { community: C, date: '2026-10-11', agent: 'Derek', lot: 1801, name: 'a.jpg', mime: 'image/jpeg', data: jpg });
own('upload', { community: C, date: '2026-10-11', agent: 'Derek', lot: 1801, name: 'b.jpg', mime: 'image/jpeg', data: jpg });
assert.strictEqual(derekFolder.kids.length, before1801 + 1, 'one folder for a new lot');

// sent tick and zip
r = team('markSent', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096, sent: true });
assert(r.ok && r.sent);
assert(team('teamView', { date: '2026-10-11' }).run.agents.find(a => a.name === 'Gita').lots.find(l => l.lot === '2096').sent, 'sent shows at once');
r = team('zip', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096 });
assert(r.ok && files[r.id].name.endsWith('.zip'));
assert.strictEqual(team('zip', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096 }).id, r.id, 'zip reused');
assert(team('teamView', { date: '2026-10-11' }).run.agents.find(a => a.name === 'Gita').lots.find(l => l.lot === '2096').files.every(f => !f.name.endsWith('.zip')), 'zip is not listed as a photo');
assert.strictEqual(post({ action: 'teamView', key: 'nope' }).ok, false, 'bad team key rejected');

// finishing run 2 makes it the default; property sizes stay small
own('notify', { community: C, date: '2026-10-11', portal: 'https://site/team.html', backend: 'https://script.google.com/x' });
assert.strictEqual(team('teamView', {}).run.date, '2026-10-11', 'finished run becomes the default');
Object.keys(props).forEach(k => assert(props[k].length < 9000, 'property ' + k + ' under the size limit'));

// older single-property plan store still reads
props.PLANS = JSON.stringify({ '2026-09-13': { community: C, lots: [['1', 'Justin']], done: true } });
assert(ctx.plans_()['2026-09-13'], 'legacy plans readable');
own('plan', { community: C, date: '2026-10-25', lots: [] });
assert(!('PLANS' in props) && props['PLAN_2026-09-13'], 'legacy plans moved to per-run keys');

// straightening photos: nothing is ever lost
const big = Buffer.alloc(60000, 7).toString('base64');
const shot = own('upload', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2140, name: 'Lot 2140 - 01.jpg', mime: 'image/jpeg', data: big });
team('zip', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2140 });
let list = own('listRun', { community: C, date: '2026-10-11' });
assert(list.ok && list.lots.some(l => l.lot === '2140' && l.files.some(f => f.id === shot.id)), 'run listed for fixing');
const got = own('getPhoto', { id: shot.id });
assert.strictEqual(got.data, big, 'photo bytes handed over intact');
let bad = own('replacePhoto', { id: shot.id, data: Buffer.alloc(100).toString('base64'), mime: 'image/jpeg' });
assert(!bad.ok && !files[shot.id].trashed, 'an incomplete copy is refused and the original stays');
const turned = Buffer.alloc(61000, 9).toString('base64');
const rep1 = own('replacePhoto', { id: shot.id, data: turned, mime: 'image/jpeg' });
assert(rep1.ok && files[rep1.id] && !files[rep1.id].trashed, 'straightened copy saved');
assert(files[shot.id].trashed && files[shot.id].name === 'Lot 2140 - 01.jpg', 'original moved to trash, not deleted');
assert.strictEqual(files[rep1.id].name, 'Lot 2140 - 01.jpg', 'copy keeps the photo name');
assert(Object.values(files).filter(f => f.parent === files[rep1.id].parent && /\.zip$/.test(f.name)).every(f => f.trashed), 'old zip of the lot cleared');
assert(!own('replacePhoto', { id: shot.id, data: turned, mime: 'image/jpeg' }).ok, 'cannot replace the same original twice');
const after = team('teamView', { date: '2026-10-11' }).run.agents.find(a => a.name === 'Gita').lots.find(l => l.lot === '2140');
assert.deepStrictEqual(after.files.map(f => f.id), [rep1.id], 'agents see exactly one photo, the straightened one');

// agents can turn photos too, but only update photos
const agentShot = own('upload', { community: C, date: '2026-10-11', agent: 'Derek', lot: 2136, name: 'Lot 2136 - 01.jpg', mime: 'image/jpeg', data: big });
assert.strictEqual(team('getPhoto', { id: agentShot.id }).data, big, 'agent can fetch an update photo');
const agentRep = team('replacePhoto', { id: agentShot.id, data: turned, mime: 'image/jpeg' });
assert(agentRep.ok && files[agentShot.id].trashed && !files[agentRep.id].trashed, 'agent can straighten an update photo, original to trash');
const stranger = ctx.DriveApp.createFolder('Andrew personal').createFile({ name: 'tax.pdf', mime: 'application/pdf', bytes: Buffer.alloc(30000) });
assert(!team('getPhoto', { id: stranger.id }).ok, 'agents cannot read files outside Pulte Pics');
assert(!team('replacePhoto', { id: stranger.id, data: turned, mime: 'image/jpeg' }).ok && !stranger.trashed, 'or replace them');
assert(!post({ action: 'replacePhoto', key: 'bad', id: agentRep.id, data: turned }).ok, 'bad team key refused');
assert(/^ALREADY_REPLACED/.test(team('replacePhoto', { id: agentShot.id, data: turned, mime: 'image/jpeg' }).error), 'a repeat save is recognised, not applied twice');
const del1 = team('trashPhoto', { id: agentRep.id });
assert(del1.ok && files[agentRep.id].trashed, 'agent page can delete a photo (to trash)');
const l2136 = team('teamView', { date: '2026-10-11' }).run.agents.find(a => a.name === 'Derek').lots.find(l => l.lot === '2136');
assert(!l2136 || !l2136.files.some(f => f.id === agentRep.id), 'deleted photo gone from the page');
assert(!team('trashPhoto', { id: stranger.id }).ok && !stranger.trashed, 'cannot delete files outside Pulte Pics');

// next-run lot list: separate from the run's photos and rankings
const todayNY = ctx.Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd');
own('saveAgents', { agents: ctx.agents_(), nextRun: '2099-01-01' });  // a future run: list open
let nl = team('nextList', {});
assert(nl.ok && !nl.locked && nl.basedOn === '2026-10-25', 'list starts from the latest run');
own('plan', { community: C, date: '2026-10-11', lots: [{ lot: 2068, agent: 'Justin' }, { lot: 1751, agent: 'Justin' }, { lot: 2096, agent: 'Gita' }, { lot: 30, agent: 'Derek' }] });
// make 2026-10-11 the latest plan for this part of the test
Object.keys(props).filter(k => k.indexOf('PLAN_') === 0 && k > 'PLAN_2026-10-11').forEach(k => delete props[k]);
delete props.NEXT_LIST;
const rankBefore = JSON.stringify(team('teamView', { date: '2026-10-11' }).run.agents.map(a => a.name + ':' + a.lots.length));
const filesBefore = JSON.stringify(Object.values(files).map(f => f.id + f.trashed).sort());
nl = team('nextList', {});
assert.deepStrictEqual(nl.lots.map(x => x.join(':')), ['2068:Justin', '1751:Justin', '2096:Gita', '30:Derek'].sort((a, b) => Number(a.split(':')[0]) - Number(b.split(':')[0])), 'seeded from the Oct 11 lot list');
nl = team('editNext', { op: 'remove', lot: 2068, by: 'Justin' });
assert(nl.ok && !nl.lots.some(x => x[0] === '2068') && nl.changes[0].op === 'remove' && nl.changes[0].by === 'Justin', 'remove a finished lot');
nl = team('editNext', { op: 'add', lot: 2210, agent: 'Gita', by: 'Justin' });
assert(nl.lots.some(x => x.join(':') === '2210:Gita') && nl.changes[0].op === 'add', 'add a lot for someone else');
nl = team('editNext', { op: 'add', lot: 30, agent: 'Justin', by: 'Justin' });
assert(nl.lots.some(x => x.join(':') === '30:Justin') && nl.changes[0].op === 'move' && nl.changes[0].from === 'Derek', 'a lot already listed moves to the new agent');
assert(!team('editNext', { op: 'add', lot: 9999, agent: 'Gita' }).ok, 'lots off the map refused');
assert(!team('editNext', { op: 'add', lot: 'abc', agent: 'Gita' }).ok, 'nonsense refused');
assert(!team('editNext', { op: 'add', lot: 500, agent: 'Nobody' }).ok, 'unknown agent refused');
assert.strictEqual(team('editNext', { op: 'remove', lot: 1234 }).lots.length, nl.lots.length, 'removing a lot not on the list changes nothing');
assert.strictEqual(JSON.stringify(team('teamView', { date: '2026-10-11' }).run.agents.map(a => a.name + ':' + a.lots.length)), rankBefore, 'rankings for the shot run unchanged');
assert.strictEqual(JSON.stringify(Object.values(files).map(f => f.id + f.trashed).sort()), filesBefore, 'no photo touched');
assert(own('nextList', {}).lots.some(x => x.join(':') === '2210:Gita'), 'photographer sees the same list');
own('saveAgents', { agents: ctx.agents_(), nextRun: todayNY });  // run day: still open
nl = team('editNext', { op: 'add', lot: 600, agent: 'Gita', by: 'Gita' });
assert(!team('nextList', {}).locked && nl.ok && nl.lots.some(x => x.join(':') === '600:Gita'), 'never locked, even on the day of the run');
nl = team('editNext', { op: 'remove', lot: 600, by: 'Gita' });
assert(nl.ok && !nl.lots.some(x => x[0] === '600'), 'and removing works on the day too');
own('saveAgents', { agents: ctx.agents_(), nextRun: '2099-01-01' });
assert(team('teamView', {}).agents.map(a => a.name).join() === ctx.agents_().map(a => a.name).join(), 'team page always gets the agent names');
own('plan', { community: C, date: '2026-10-25', lots: [{ lot: 2210, agent: 'Gita' }] });
nl = team('nextList', {});
assert(nl.basedOn === '2026-10-25' && nl.lots.length === 1 && !nl.changes.length, 'after the next run is shot, the list starts over from it');
assert(props.NEXT_LIST === undefined || props.NEXT_LIST.length < 9000, 'list stays small');

// the last run's photos expire: the next list is still there, from the saved list or from the trashed folders
const listBefore = JSON.stringify(team('nextList', {}).lots);
const trashRuns = on => { const it = ctx.DriveApp.getFolderById(props.ROOT_FOLDER_ID).getFolders(); while (it.hasNext()) { const ds = it.next().getFolders(); while (ds.hasNext()) ds.next().setTrashed(on); } props.VIEW_VER = String(Number(props.VIEW_VER || 0) + 1); };
trashRuns(true);
assert.strictEqual(JSON.stringify(team('nextList', {}).lots), listBefore, 'saved list survives the photos expiring');
const savedList = props.NEXT_LIST;
const savedPlans = Object.keys(props).filter(k => k.indexOf('PLAN_') === 0).map(k => [k, props[k]]);
savedPlans.forEach(p => delete props[p[0]]);
delete props.NEXT_LIST;
nl = team('nextList', {});
assert(nl.ok && nl.lots.length > 0 && nl.lots.every(x => /^\d+$/.test(x[0])), 'with no plan or list saved, it starts from the trashed folders of the last run: ' + nl.lots.length);
assert(props.NEXT_LIST && JSON.parse(props.NEXT_LIST).fresh === undefined, 'starting list is kept');
savedPlans.forEach(p => { props[p[0]] = p[1]; });
props.NEXT_LIST = savedList;
const tv0 = team('teamView', {});
assert(tv0.ok && !tv0.run && tv0.agents.length === ctx.agents_().length, 'no run left: page still gets the agents');
trashRuns(false);

// team passcode: checked by the script, so the public page code cannot skip it
r = own('saveAgents', { agents: ctx.agents_(), passcode: 'Verdana26' });
assert.strictEqual(r.passcode, 'Verdana26', 'passcode saved and shown to the owner');
const withPass = (action, b, pass) => post(Object.assign({ action, key, pass }, b));
assert(/^PASSCODE_NEEDED/.test(withPass('teamView', {}).error), 'no passcode: asked for it');
assert(/^PASSCODE_WRONG/.test(withPass('teamView', {}, 'nope').error), 'wrong passcode refused');
assert(withPass('teamView', {}, 'verdana26 ').ok, 'right passcode works, ignoring case and spaces');
assert(/^PASSCODE_/.test(withPass('markSent', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096, sent: false }).error), 'sent tick needs the passcode');
assert(/^PASSCODE_/.test(withPass('zip', { community: C, date: '2026-10-11', agent: 'Gita', lot: 2096 }).error), 'zip needs the passcode');
const agentKey = ctx.agents_()[0].key;
assert(/^PASSCODE_/.test(post({ action: 'agentView', key: agentKey }).error), 'old per-agent links need it too');
assert(post({ action: 'agentView', key: agentKey, pass: 'Verdana26' }).ok);
for (let i = 0; i < 30; i++) withPass('teamView', {}, 'guess' + i);
assert(/^PASSCODE_LOCKED/.test(withPass('teamView', {}, 'Verdana26').error), 'guessing pauses passcode checks');
Object.keys(cache).forEach(k => { if (k === 'passfails') delete cache[k]; }); // ten minutes later
assert(withPass('teamView', {}, 'Verdana26').ok, 'works again after the pause');
own('saveAgents', { agents: ctx.agents_(), passcode: '' });
assert(withPass('teamView', {}).ok, 'clearing the passcode opens the link again');
r = own('saveAgents', { agents: ctx.agents_() });
assert.strictEqual(r.passcode, '', 'saving without a passcode field leaves it alone');

// expiry: old runs leave Google storage for good once the Drive service is on; nothing else is touched
const community = ctx.child_(ctx.rootFolder_(), C, true);
const mkRun = (date, trashed) => { const d = community.createFolder(date); d.createFolder('Gita').createFolder('Lot 5').createFile({ name: 'Lot 5 - 01.jpg', mime: 'image/jpeg', bytes: Buffer.alloc(10) }); d.trashed = !!trashed; return d; };
const todayStr = ctx.Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd');
const oldLive = mkRun('2025-01-05'), oldTrashed = mkRun('2025-01-19', true), recent = mkRun(todayStr === '2026-10-25' ? '2026-10-26' : todayStr);
const notARun = community.createFolder('Keep me');
const personal = ctx.DriveApp.createFolder('Andrew personal 2025-01-05'); personal.trashed = true;
delete ctx.Drive;
r = own('ping', {});
assert(r.storage && r.storage.purge === false && r.storage.used === 9e9 && r.storage.limit === 15e9, 'storage shown without the Drive service');
assert(ctx.cleanup() >= 1 && oldLive.trashed && community.kids.includes(oldTrashed) && !recent.isTrashed() && !notARun.trashed, 'without the Drive service: old runs to the trash, as before');
oldLive.trashed = false;
const removedIds = [];
ctx.Drive = {
  Files: { remove: id => { const f = folders[id]; removedIds.push(id); f.parent.kids = f.parent.kids.filter(k => k !== f); } },
  About: { get: () => ({ storageQuota: { usage: '14200000000', limit: '16106127360', usageInDriveTrash: '2100000000' } }) },
};
r = own('ping', {});
assert(r.storage.purge && r.storage.used === 14.2e9 && r.storage.trash === 2.1e9, 'full storage numbers with the Drive service');
const n = ctx.cleanup();
assert(n >= 2 && removedIds.includes(oldLive.id) && removedIds.includes(oldTrashed.id), 'expired runs deleted for good, including one already in the trash');
assert(community.kids.includes(recent) && !recent.isTrashed() && community.kids.includes(notARun) && !removedIds.includes(personal.id), 'recent runs, other folders and anything outside Pulte Pics untouched');
ctx.Drive.Files.remove = () => { throw new Error('Drive refused'); };
const stubborn = mkRun('2025-02-02');
ctx.cleanup();
assert(stubborn.trashed, 'if deleting for good fails, the run still goes to the trash');
delete ctx.Drive;

// wipe
ctx.cleanup();
r = own('wipe', {});
assert(r.ok && r.runs >= 0, 'wipe ran (the daily cleanup may already have removed old test runs, depending on the date)');
assert(!Object.keys(props).some(k => k.indexOf('PLAN') === 0), 'wipe cleared plans');
assert.strictEqual(team('teamView', {}).run, null, 'empty after wipe');

console.log('all backend checks passed');
