'use strict';
const $ = id => document.getElementById(id);
const node = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
};
function button(text, run, cls) {
  const el = node('button', cls, text);
  el.type = 'button';
  el.onclick = run;
  return el;
}
function icon(name) {
  const svg = $('side').firstElementChild.cloneNode(true);
  svg.firstElementChild.setAttribute('href','#i-' + name);
  return svg;
}
function iconButton(name, label, run, cls = '') {
  const el = button('',run,'icon ' + cls);
  el.append(icon(name));
  el.title = label;
  el.setAttribute('aria-label',label);
  return el;
}
/** What a recording can be saved as: the file's ending, a name and, where it is not plain, what it is for. */
const FORMATS = [
  ['mp4','With subtitles','One file to keep. Plays in video players such as VLC, and reopens here without transcribing again.'],
  ['srt','Subtitles','Keep it next to the recording, with the same file name.'],
  ['m4a','Original'],
  ['docx','Word'],['txt','Plain text'],['md','Markdown'],
  ['html','Web page','Search and listen in a browser, without this app. Keep it next to the recording.']
];
const linkFor = format => format === 'm4a' ? 'source' : 'export?format=' + format;
/** A format's icon, name and ending. The original keeps the ending it came with. */
const kind = ([key,name],source) => {
  const ending = key === 'm4a' ? source : key;
  return [icon(key),node('span','',name),...ending ? [node('span','ending','.' + ending.toLowerCase())] : []];
};
/** Shows a name, shortened in the middle where it does not fit: names often differ only at the end. */
function nameIn(el, name) {
  el.classList.add('cut');
  el.dataset.name = name;   // The stylesheet gives the element the width of the whole name.
  el.setAttribute('aria-label',name);
  el.replaceChildren(node('span','',name));
  fitting.unobserve(el);
  fitting.observe(el);
  return el;
}
const fitting = new ResizeObserver(changes => {
  for (const {target} of changes) if (target.isConnected) fitName(target); else fitting.unobserve(target);
});
const ruler = document.createElement('canvas').getContext('2d'), graphemes = new Intl.Segmenter();
function fitName(el) {
  const name = el.dataset.name, text = el.firstChild;
  text.textContent = name;
  const whole = text.scrollWidth, room = text.clientWidth;
  if (whole <= room || !room) return;
  // The canvas compares lengths without a layout for each; the page's own width of the whole name sets its scale.
  ruler.font = getComputedStyle(el).font;
  const scale = whole / ruler.measureText(name).width, letters = Array.from(graphemes.segment(name),part => part.segment);
  const keep = n => letters.slice(0,Math.ceil(n / 2)).join('').trimEnd() + '…' + letters.slice(letters.length - Math.floor(n / 2)).join('').trimStart();
  let low = 0, high = letters.length - 1;
  while (low < high) { const n = (low + high + 1) >> 1; if (ruler.measureText(keep(n)).width * scale <= room - 1) low = n; else high = n - 1; }
  do text.textContent = keep(low); while (text.scrollWidth > room && --low > 1);
}
/** A covered window draws nothing, so what moves or fades in would stay at its start: a clock ends it as well. */
function animate(el, frames, duration, easing) {
  if (document.hidden || matchMedia('(prefers-reduced-motion:reduce)').matches) return;
  const move = el.animate(frames,{duration,easing});
  setTimeout(() => move.cancel(),duration + 60);
}
function spoken(seconds) {
  const n = Math.round(seconds || 0), h = Math.floor(n / 3600), m = Math.floor(n % 3600 / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${n % 60}s` : `${n}s`;
}
const day = date => new Date(date).toLocaleString('en-US',{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'});

function clock(seconds) {
  const n = Math.max(0, Math.floor(seconds || 0));
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .map(v => String(v).padStart(2, '0')).join(':');
}
const headers = {'X-Requested-With':'transcriber'};
async function api(path, method = 'GET', body) {
  const res = await fetch((path.startsWith('/api') ? '' : '/api/jobs') + path, {method, headers, body:JSON.stringify(body)});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}
function fail(err) {
  $('error').firstElementChild.textContent = err.message || err;
  $('error').hidden = false;
}
$('error').lastElementChild.onclick = () => $('error').hidden = true;

// MARK: Questions, asked the way the system asks them

/** Resolves to null if the answer is no; else to true, the new `text`, or the new `date` in milliseconds. */
async function question({title,detail = '',action = 'OK',danger = false,text,date}) {
  if (shell) return await shell.postMessage({do:'ask',title,detail,action,danger,text,date}) ?? null;
  if (text !== undefined) return prompt(title,text);
  if (date === undefined) return confirm([title,detail].filter(Boolean).join('\n\n')) || null;
  const local = new Date(date - new Date(date).getTimezoneOffset() * 60000).toISOString().slice(0,16).replace('T',' ');
  const answer = prompt(title,local);
  return answer === null ? null : new Date(answer.trim().replace(' ','T')).getTime();
}
/** A long title for a question: its start and end, without broken words. */
const shorter = title => title.length > 44 ? title.slice(0,24).replace(/\s+\S{0,9}$/,'') + ' … ' + title.slice(-18).replace(/^\S{0,9}\s+/,'') : title;

// MARK: The window's bar

const shell = window.webkit?.messageHandlers?.window;
/** The app says how much room its three buttons take. The bar keeps its size when the page is zoomed. */
let unit = 1;
function fitWindow(room, zoom) {
  unit = 1 / zoom;
  document.documentElement.style.setProperty('--room',room + 'px');
  document.documentElement.style.setProperty('--unit',unit);
  document.querySelectorAll('.bar,#side').forEach(el => el.style.zoom = unit);
}
// The page covers the title bar, so its empty parts do what a title bar does.
if (shell) document.addEventListener('mousedown',e => {
  if (e.button || e.clientY > 52 * unit || document.querySelector('dialog[open]') || e.target.closest('button,input,select,label,.field,details,#error')) return;
  e.preventDefault();
  document.activeElement.blur();
  shell.postMessage({do:e.detail === 2 ? 'double' : 'drag'});
});

// MARK: Fingers

/** The app calls this for each touch: the page itself is told of a mouse. Small controls then take a finger
    from further away, and what a mouse finds by hovering is shown, until the mouse is used again. */
let touchedAt = -Infinity;
function touched() {
  touchedAt = performance.now();
  document.documentElement.classList.add('touch');
}
addEventListener('pointerdown',e => { if (e.pointerType === 'touch') touched(); },true);
addEventListener('pointermove',e => {
  if (e.pointerType !== 'touch' && !e.buttons && (e.movementX || e.movementY) && performance.now() - touchedAt > 1000) document.documentElement.classList.remove('touch');
},true);

// Where each recording was left, so hours of audio need not be found again.
function remembered(id) { return Number(localStorage.getItem('at-' + id)) || 0; }

let timer, listRequest = 0;
const labels = {recording:'Recording', queued:'Waiting', running:'Transcribing', done:'Done', canceled:'Canceled',
  error:'Failed', interrupted:'Interrupted'};
function meter(percent) {
  const bar = node('progress');
  bar.max = 100;
  bar.value = percent || 0;
  bar.setAttribute('aria-label','Progress');
  return bar;
}
// MARK: Waveforms: how loud, and in the colour of whoever speaks

const waves = new Map();
/** Measured once per recording by the server; the first time takes a moment for long ones. */
async function wave(id, version) {
  const key = id + version;
  for (let i = 0; !waves.has(key) && i < 200; i++) {
    const found = await api('/' + id + '/wave');
    if (found.levels) waves.set(key,found);
    else await new Promise(done => setTimeout(done,Math.min(150 * (i + 1),2000)));
  }
  return waves.get(key);
}
/** Who speaks most in each of `count` equal parts of a recording, or -1 where nobody does. */
function speakers(spans, count) {
  if (spans.who?.length === count) return spans.who;
  const shares = Array.from({length:count},() => new Map());
  for (const [start,end,who] of spans)
    for (let i = Math.max(0,Math.floor(start * count)); i < count && i < end * count; i++) {
      const share = Math.min(end * count,i + 1) - Math.max(start * count,i);
      shares[i].set(who,(shares[i].get(who) || 0) + share);
    }
  return spans.who = shares.map(part => [...part].reduce((most,one) => one[1] > most[1] ? one : most,[-1,0])[0]);
}
/** Bars from the middle outwards. `tint` gets a bar's speaker and place, and returns [colour, strength]. */
function drawBars(canvas, found, wide, high, thick, gap, tint) {
  const ratio = devicePixelRatio, pen = canvas.getContext('2d'), count = Math.max(1,Math.floor((wide + gap) / (thick + gap)));
  canvas.width = Math.round(wide * ratio);
  canvas.height = Math.round(high * ratio);
  pen.scale(ratio,ratio);
  const levels = found?.levels || [], who = speakers(found?.spans || [],count), bars = [];
  for (let i = 0; i < count; i++) {
    const part = levels.slice(Math.floor(i * levels.length / count),Math.max(Math.floor((i + 1) * levels.length / count),Math.floor(i * levels.length / count) + 1));
    bars.push(part.length ? part.reduce((a,b) => a + b,0) / part.length : 0);
  }
  // Averaging many hours into few bars flattens them, so use the full height again.
  const low = Math.min(...bars), room = Math.max(Math.max(...bars) - low,20);
  for (let i = 0; i < count; i++) {
    const tall = levels.length ? Math.max(thick,((bars[i] - low) / room) ** 1.2 * high) : thick;
    [pen.fillStyle,pen.globalAlpha] = tint(who[i],(i + .5) / count);
    pen.beginPath();
    pen.roundRect(i * (thick + gap),(high - tall) / 2,thick,tall,thick / 2);
    pen.fill();
  }
}
const colour = name => getComputedStyle(document.documentElement).getPropertyValue('--' + name).trim();
const tone = n => colour('abcdef'[n % 6]);
// MARK: Several recordings at once

let library = [], picking = false, lastPicked = null, bulk = null;
const picked = new Set();
const canPick = job => !['running','queued','recording'].includes(job.progress.state);
const chosen = () => library.filter(job => picked.has(job.id));
const several = n => n === 1 ? '1 recording' : n + ' recordings';
function openOrPick(e, job) {
  if (!picking && !e.metaKey && !e.shiftKey) { if (job.id !== opened()) open(job.id); return; }
  if (bulk || !canPick(job)) return;
  if (!picking) {
    pickMode(true);
    // As elsewhere on the Mac, the recording that is open is already part of the selection.
    const current = library.find(one => one.id === opened());
    if (current && current.id !== job.id && canPick(current)) picked.add(lastPicked = current.id);
  }
  const all = library.filter(canPick).map(j => j.id), from = all.indexOf(lastPicked), to = all.indexOf(job.id);
  if (e.shiftKey && from >= 0) for (const id of all.slice(Math.min(from,to),Math.max(from,to) + 1)) picked.add(id);
  else if (!picked.delete(job.id)) picked.add(job.id);
  lastPicked = job.id;
  showPicker();
}
function pickMode(on) {
  picking = on;
  picked.clear();
  lastPicked = null;
  $('app').classList.toggle('picking',on);
  $('pick').textContent = on ? 'Done' : 'Select';
  showPicker();
}
function showPicked(el) {
  const on = picked.has(el.dataset.job);
  el.classList.toggle('picked',on);
  if (picking) { el.setAttribute('role','checkbox'); el.setAttribute('aria-checked',String(on)); }
  else { el.removeAttribute('role'); el.removeAttribute('aria-checked'); }
}
function showPicker() {
  const n = picked.size, all = library.filter(canPick).length, ready = chosen().filter(job => job.progress.state === 'done').length;
  $('picker').hidden = !picking;
  $('tools').hidden = picking;
  $('picked').textContent = bulk ? bulk.text : n + ' selected';
  $('pickAll').textContent = n && n === all ? 'None' : 'All';
  for (const id of ['pickAll','pickSave','pickTrash']) $(id).hidden = !!bulk;
  $('pickStop').hidden = !bulk?.stoppable;
  $('pick').disabled = !!bulk || !$('found').hidden;
  $('pickSave').disabled = !ready;
  $('pickTrash').disabled = !n;
  document.querySelectorAll('#list .entry').forEach(showPicked);
}
$('pick').onclick = () => pickMode(!picking);
$('pickAll').onclick = () => {
  const all = library.filter(canPick), full = picked.size === all.length;
  picked.clear();
  if (!full) for (const job of all) picked.add(job.id);
  showPicker();
};
/** Does one thing to each recording in turn, and says which ones did not work. */
async function each(jobs, verb, stoppable, work) {
  const failed = [];
  let reason;
  bulk = {stoppable,stopped:false};
  for (const [i,job] of jobs.entries()) {
    if (bulk.stopped) break;
    bulk.text = jobs.length > 1 ? `${verb} ${i + 1} of ${jobs.length}…` : verb + '…';
    showPicker();
    try { await work(job); }
    catch (err) { failed.push(job.title); reason = err.message || err; }
  }
  const stopped = bulk.stopped;
  bulk = null;
  if (failed.length) fail(`${several(failed.length)} did not work: ${failed.slice(0,3).join(', ')}${failed.length > 3 ? '…' : ''}. ${reason}`);
  if (failed.length || stopped) showPicker();
  else pickMode(false);
  await refresh();
}
$('pickStop').onclick = () => { if (bulk) { bulk.stopped = true; $('pickStop').disabled = true; } };
const confirmTrash = jobs => question({action:'Move to Trash',danger:true,
  title:jobs.length === 1 ? `Move “${shorter(jobs[0].title)}” to the Trash?` : `Move ${jobs.length} recordings to the Trash?`,
  detail:jobs.length === 1 ? 'The recording and its transcript are moved together.' : 'The recordings and their transcripts are moved together.'});
$('pickTrash').onclick = async () => {
  const jobs = chosen();
  if (!jobs.length || bulk) return;
  if (!await confirmTrash(jobs) || bulk) return;
  if (picked.has(opened())) quiet();
  await each(jobs,'Moving',false,job => api('/' + job.id,'DELETE'));
};
// In the app, the window asks for the folder and writes there; a browser puts files in its downloads folder.
const files = window.webkit?.messageHandlers?.files;
$('pickSave').onclick = () => {
  const ready = chosen().filter(job => job.progress.state === 'done');
  if (!ready.length || bulk) return;
  $('bulkTitle').textContent = 'Save ' + several(ready.length);
  $('bulkSave').textContent = files ? 'Choose folder…' : 'Save';
  offerFormats($('bulkFormats'));
  $('bulk').showModal();
  $('bulkFormats').querySelector(':checked').focus();
};
$('bulkCancel').onclick = () => $('bulk').close();
$('bulkForm').onsubmit = async e => {
  e.preventDefault();
  const format = $('bulkFormats').querySelector(':checked').value, ready = chosen().filter(job => job.progress.state === 'done');
  localStorage.setItem('format',format);
  $('bulk').close();
  if (files && !await files.postMessage({do:'folder'})) return;
  $('pickStop').disabled = false;
  await each(ready,'Saving',true,async job => {
    if (format === 'mp4') while (!(await api('/' + job.id + '/package','POST')).ready) if (bulk.stopped) return;
    const link = '/api/jobs/' + job.id + '/' + linkFor(format);
    if (files) return files.postMessage({do:'save',link});
    const a = node('a');
    a.href = link;
    a.download = '';
    a.click();
    await new Promise(done => setTimeout(done,400));   // Browsers drop downloads that start together.
  });
  if (files) await files.postMessage({do:'done'});
};
document.addEventListener('keydown',e => {
  if (!picking || $('app').hidden || bulk || document.querySelector('dialog[open]') || e.target.matches('input,textarea')) return;
  if (e.key === 'Escape') pickMode(false);
  else if (e.metaKey && e.key.toLowerCase() === 'a') { if (picked.size < library.filter(canPick).length) $('pickAll').click(); }
  else if (e.key === 'Backspace' || e.key === 'Delete') $('pickTrash').click();
  else return;
  e.preventDefault();
});

const collator = new Intl.Collator('zh-Hans-CN',{numeric:true,sensitivity:'base'});
const lengthOf = job => job.duration ?? (canPick(job) ? -1 : Infinity);   // Still running: first. Failed: last.
/** The server sends the newest first. */
function arrange(jobs) {
  const by = {oldest:() => jobs.reverse(),name:() => jobs.sort((a,b) => collator.compare(a.title,b.title)),
    longest:() => jobs.sort((a,b) => lengthOf(a) === lengthOf(b) ? 0 : lengthOf(b) - lengthOf(a)),
    custom:() => jobs.sort((a,b) => (a.place ?? -1) - (b.place ?? -1))};   // New recordings come first until they are dragged.
  return by[$('sort').value]?.() || jobs;
}
$('sort').value = localStorage.getItem('sort') || 'newest';
if (!$('sort').value) $('sort').value = 'newest';
$('sort').onchange = () => {
  // Without an order of one's own yet, it starts as what is on screen.
  if ($('sort').value === 'custom' && library.every(job => job.place == null)) return reorder(library.map(job => job.id));
  localStorage.setItem('sort',$('sort').value);
  refresh();
};
async function reorder(ids) {
  for (const job of library) job.place = ids.indexOf(job.id);
  $('sort').value = 'custom';
  localStorage.setItem('sort','custom');
  arrange(library);
  showList();
  listRequest++;   // A list asked for before this has the old order.
  try { await api('/api/order','POST',ids); }
  catch (err) { fail(err); }
  refresh();
}

// MARK: The sidebar: all recordings, next to the open one

const opened = () => path?.slice(1);
async function refresh() {
  clearTimeout(timer);
  if (take || drag) return;
  const request = ++listRequest;
  let jobs;
  try { jobs = arrange(await api('')); }
  catch (err) { return fail('Could not load the recordings. Reload the page, or reopen the app.'); }
  if (request !== listRequest || take || drag) return;
  // Keep looking even when nothing is running: the command line adds recordings too.
  timer = setTimeout(refresh,jobs.some(job => ['queued','running'].includes(job.progress.state)) ? 1500 : 4000);
  const at = library.findIndex(job => job.id === opened());
  library = jobs;
  for (const id of picked) if (!jobs.some(job => job.id === id && canPick(job))) picked.delete(id);
  if (picking && !jobs.length) pickMode(false);
  showList();
  if (loading) return;
  const job = jobs.find(job => job.id === opened());
  if (job) { if (!$('state').hidden) job.progress.state === 'done' ? navigate() : showProgress(job); return; }
  // Nothing is open, or it is gone: go on with the recording that took its place in the list.
  if (!jobs.length) return closeRecording('drop');
  const last = localStorage.getItem('open');
  open((at >= 0 ? jobs[Math.min(at,jobs.length - 1)] : jobs.find(job => job.id === last) ||
    jobs.find(job => job.progress.state === 'done') || jobs[0]).id);
}
let entries = '', entryFor;
function showList() {
  const now = opened(), state = JSON.stringify([now,library]);
  $('pick').hidden = !library.length;
  $('sortBox').hidden = library.length < 2;
  $('total').textContent = library.length || '';
  if (state === entries) return showPicker();
  const moved = entryFor !== now, focused = document.activeElement.closest('#list .entry')?.dataset.job;
  entries = state;
  entryFor = now;
  $('list').replaceChildren(...library.map(entry));
  showPicker();
  if (moved) $('list').querySelector('[aria-current]')?.scrollIntoView({block:'nearest'});
  if (focused) entryOf(focused)?.focus({preventScroll:true});
}
const entryOf = id => Array.from($('list').children).find(el => el.dataset.job === id);
function entry(job) {
  const p = job.progress, el = button('',e => openOrPick(e,job),'entry'), tick = node('span','tick');
  el.dataset.job = job.id;
  el.draggable = true;
  if (job.id === opened()) el.setAttribute('aria-current','true');
  tick.append(icon('check'));
  el.append(tick,nameIn(node('strong'),job.title),node('span','num' + (p.state === 'error' ? ' problem' : ''),
    p.state === 'done' ? shortDay(job.created) + ' · ' + spoken(job.duration) :
    p.state === 'running' ? (p.eta_seconds != null ? spoken(p.eta_seconds) + ' left' : labels.running + ' ' + Math.floor(p.percent || 0) + '%') : labels[p.state]));
  if (p.state === 'running') el.append(meter(p.percent));
  if (!canPick(job)) el.classList.add('busy');
  if ($('list').dataset.aimed === job.id) el.classList.add('aimed');   // Its menu is open.
  const heard = remembered(job.id);
  el.title = [job.title,job.people?.join(', '),heard > 5 && 'Listened to ' + clock(heard),p.error].filter(Boolean).join('\n');
  return el;
}
const shortDay = date => new Date(date).toLocaleDateString('en-US',{month:'short',day:'numeric',...(new Date(date).getFullYear() !== new Date().getFullYear() && {year:'numeric'})});
$('list').onkeydown = e => {
  if (!['ArrowUp','ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  e.stopPropagation();
  const all = Array.from($('list').children);
  const next = all[all.indexOf(document.activeElement) + (e.key === 'ArrowUp' ? -1 : 1)];
  if (next) { next.focus(); if (!picking) next.click(); }
};
function toggleSidebar(on = !$('app').classList.contains('side')) {
  if ($('app').hidden) return;
  localStorage.setItem('sidebar',on ? 'on' : 'off');
  holdPlace();
  setSidebar(on);
}
function setSidebar(on) {
  $('app').classList.toggle('side',on);
  $('library').inert = !on;
  $('side').setAttribute('aria-expanded',String(on));
  tellShell();
}
/** The app's View menu follows this. */
const tellShell = () => shell?.postMessage({do:'sidebar',...(!$('app').hidden && {shown:$('app').classList.contains('side')})});
$('side').onclick = () => toggleSidebar();

const widest = () => Math.max(220,Math.min(440,innerWidth * .4));
function setSide(width) { document.documentElement.style.setProperty('--side',Math.round(Math.max(220,Math.min(widest(),width))) + 'px'); }
const usual = 272;
setSide(Number(localStorage.getItem('side')) || usual);
addEventListener('resize',() => setSide(Number(localStorage.getItem('side')) || usual));
$('edge').onpointerdown = e => {
  if (e.button) return;
  const from = $('library').offsetWidth - e.clientX, work = new AbortController(), {signal} = work;
  $('edge').setPointerCapture(e.pointerId);
  $('app').classList.add('sizing');
  holdPlace();
  clearTimeout(holdPlace.end);
  $('edge').addEventListener('pointermove',move => setSide(from + move.clientX),{signal});
  for (const end of ['pointerup','pointercancel']) $('edge').addEventListener(end,() => {
    work.abort();
    held = null;
    $('app').classList.remove('sizing');
    localStorage.setItem('side',$('library').offsetWidth);
  },{signal});
};
$('edge').ondblclick = () => { localStorage.removeItem('side'); setSide(usual); };

// MARK: Dragging recordings into an order of one's own

let drag = null;
// The system's own drag and drop: a mouse starts it at once, a finger after holding still, and Escape ends it.
$('list').addEventListener('dragstart',e => {
  const held = e.target.closest?.('.entry');
  if (!held || bulk || library.length < 2) return e.preventDefault();
  // A selected recording takes the other selected ones along.
  const ids = picked.has(held.dataset.job) ? library.map(job => job.id).filter(id => picked.has(id)) : [held.dataset.job];
  const card = node('div','card'), line = node('div','insert'), box = $('shelf');
  card.append(icon('wave'),node('span','',held.querySelector('.cut').dataset.name));
  if (ids.length > 1) card.append(node('b','',ids.length));
  document.body.append(card,line);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('application/x-recordings',ids.join());   // For this list only: it means nothing to other apps.
  e.dataTransfer.setDragImage(card,18,18);
  setTimeout(() => {   // The picture is taken after this event.
    card.remove();
    if (drag) for (const id of ids) entryOf(id)?.classList.add('held');
  });
  line.hidden = true;
  let y = null, spot = null, frame, last, gone;
  /** The line goes between the two rows nearest to the pointer. */
  function mark() {
    const area = box.getBoundingClientRect(), rows = Array.from($('list').children,el => el.getBoundingClientRect());
    const edges = [...rows.map(r => r.top - .5),rows.at(-1).bottom + .5];
    spot = y === null ? null : edges.reduce((best,at,i) => Math.abs(at - y) < Math.abs(edges[best] - y) ? i : best,0);
    line.hidden = spot === null || edges[spot] < area.top - 1 || edges[spot] > area.bottom;
    if (line.hidden) return;
    line.style.left = rows[0].left + 'px';
    line.style.width = rows[0].width + 'px';
    line.style.top = Math.max(edges[spot],area.top + 4) + 'px';
  }
  /** Near its edge the list scrolls: faster the nearer. */
  function roll(now) {
    const area = box.getBoundingClientRect(), near = 44, time = Math.min(now - (last ?? now),50) / 1000;
    const pull = y === null ? 0 : Math.max(0,y - area.bottom + near) - Math.max(0,area.top + near - y);
    if (pull) {
      box.scrollTop += Math[pull > 0 ? 'ceil' : 'floor'](Math.max(-1,Math.min(1,pull / near)) * 800 * time);
      mark();
    }
    last = now;
    frame = requestAnimationFrame(roll);
  }
  frame = requestAnimationFrame(roll);
  drag = {
    over(e) {
      clearTimeout(gone);
      const area = $('library').getBoundingClientRect();
      const inside = e.clientX >= area.left && e.clientX <= area.right && e.clientY >= box.getBoundingClientRect().top - 40;
      y = inside ? e.clientY : null;
      e.dataTransfer.dropEffect = inside ? 'move' : 'none';
      mark();
    },
    // Also sent between two rows, and then the next `over` follows at once.
    away() { clearTimeout(gone); gone = setTimeout(() => { y = null; mark(); },120); },
    drop() {
      const all = library.map(job => job.id), to = spot, seen = places();
      this.end();
      if (to === null) return;
      const rest = part => part.filter(id => !ids.includes(id)), order = [...rest(all.slice(0,to)),...ids,...rest(all.slice(to))];
      if (order.every((id,i) => id === all[i])) return;
      reorder(order);
      glide(seen);
    },
    end() {
      drag = null;
      clearTimeout(gone);
      cancelAnimationFrame(frame);
      line.remove();
      card.remove();
      document.querySelectorAll('.held').forEach(el => el.classList.remove('held'));
      refresh();
    }
  };
});
const places = () => new Map(Array.from($('list').children,el => [el.dataset.job,el.getBoundingClientRect().top]));
/** The rows move from where they were seen to their new places. */
function glide(seen) {
  for (const [id,top] of places()) {
    const far = seen.get(id) - top;
    if (far) animate(entryOf(id),{transform:[`translateY(${far}px)`,'none']},220,'cubic-bezier(.3,.7,.2,1)');
  }
}
for (const type of ['dragenter','dragover']) document.addEventListener(type,e => { if (drag) { e.preventDefault(); drag.over(e); } });
document.addEventListener('dragleave',() => drag?.away());
document.addEventListener('drop',() => drag?.drop());
document.addEventListener('dragend',() => drag?.end());
addEventListener('pointerdown',() => drag?.end(),true);   // Nothing can be pressed during a drag, so it is over.

// The text wraps anew while the sidebar opens; keep the paragraph being read where it is.
let held = null;
function holdPlace() {
  const box = scrollBox.getBoundingClientRect();
  const el = Array.from($('transcript').children).find(p => p.getBoundingClientRect().bottom > box.top + 8);
  held = el && {el,top:el.getBoundingClientRect().top};
  clearTimeout(holdPlace.end);
  holdPlace.end = setTimeout(() => held = null,450);
}
new ResizeObserver(() => { if (held?.el.isConnected) scrollBox.scrollTop += held.el.getBoundingClientRect().top - held.top; }).observe($('scroll'));

const offerVoices = select => select.replaceChildren(new Option('Detect automatically',''),...Array.from({length:10},(_,i) => new Option(i ? i + 1 + ' people' : '1 person',i + 1)));
document.querySelectorAll('.voices').forEach(offerVoices);
let asked = Promise.resolve();
/** Asks how many people speak in each of these files. Resolves to the numbers, 0 where unknown, or to null for no import.
    The app calls this as well, for files opened in Finder. Those with a transcript are not asked about. */
function askVoices(names, scripted = []) {
  const ask = () => new Promise(resolve => {
    if (take || names.every((_,i) => scripted[i])) return resolve(names.map(() => 0));
    const rows = names.map((name,i) => {
      const row = node('label'), select = node('select','voices');
      row.append(nameIn(node('span'),name),scripted[i] ? node('span','num','Has a transcript') : select);
      offerVoices(select);
      select.setAttribute('aria-label','People who speak in ' + name);
      return [row,select];
    });
    $('incomingTitle').textContent = names.length === 1 ? 'Import recording' : `Import ${names.length} recordings`;
    $('arrivals').replaceChildren(...rows.map(row => row[0]));
    let answer = null;
    $('incomingForm').onsubmit = e => { e.preventDefault(); answer = rows.map(row => Number(row[1].value)); $('incoming').close(); };
    $('incoming').onclose = () => resolve(answer);
    $('incoming').showModal();
    $('incomingStart').focus();
  });
  return asked = asked.then(ask,ask);
}
$('incomingCancel').onclick = () => $('incoming').close();
let uploading = Promise.resolve();
const stem = name => name.replace(/\.[^.]*$/,'').normalize('NFC');
async function addFiles(files) {
  const words = $('terms').value, list = Array.from(files);
  const scripts = list.filter(f => /\.(html?|srt|vtt)$/i.test(f.name));
  const media = list.filter(f => !scripts.includes(f));
  const pairs = new Map();
  // Prefer the lossless listening file when a recording comes with several transcripts.
  scripts.sort((a,b) => /html?$/i.test(b.name) - /html?$/i.test(a.name));
  for (const file of media) {
    const found = scripts.find(s => stem(s.name) === stem(file.name)) || (media.length === 1 && scripts[0]);
    if (found) pairs.set(file,found);
  }
  if (scripts.some(s => !Array.from(pairs.values()).some(p => p === s || stem(p.name) === stem(s.name))))
    fail(media.length ? 'A transcript has no recording with the same name. Rename them to match, or drop one pair at a time.' :
      'Drop the transcript together with its recording.');
  if (!media.length) return;
  const voices = await askVoices(media.map(file => file.name),media.map(file => pairs.has(file)));
  if (!voices) return;
  for (const [i,file] of media.entries()) {
    const el = node('div','entry upload');
    el.append(nameIn(node('strong'),file.name),node('span','num','Waiting to import'));
    $('uploads').append(el);
    uploading = uploading.then(async () => {
      let token;
      if (pairs.has(file)) {
        const res = await fetch('/api/import',{method:'POST',body:pairs.get(file),
          headers:{...headers,'X-Filename':encodeURIComponent(pairs.get(file).name)}});
        const reply = await res.json();
        if (!res.ok) throw new Error(reply.error);
        token = reply.token;
      }
      await upload(file,words,el,token,voices[i]);
    }).catch(err => { el.remove(); fail(err); });
  }
}
function upload(file,words,el,token,voices) {
  return new Promise(resolve => {
    const bar = meter(0), label = el.querySelector('.num'), what = token ? 'Importing with its transcript ' : 'Importing ';
    const xhr = new XMLHttpRequest();
    label.textContent = what + '0%';
    el.append(bar,iconButton('close','Cancel',() => xhr.abort(),'small'));
    xhr.open('POST','/api/jobs');
    xhr.setRequestHeader('X-Requested-With','transcriber');
    xhr.setRequestHeader('X-Filename',encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Hotwords',encodeURIComponent(words));
    if (token) xhr.setRequestHeader('X-Transcript',token);
    if (voices) xhr.setRequestHeader('X-Voices',voices);
    xhr.responseType = 'json';
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) {
        bar.value = e.loaded * 100 / e.total;
        label.textContent = what + Math.floor(bar.value) + '%';
      }
    };
    xhr.onload = () => {
      if (xhr.status !== 201) fail(xhr.response?.error || 'Import failed. Try again.');
    };
    xhr.onerror = () => fail('Import was interrupted. Try again.');
    xhr.onloadend = () => { el.remove(); refresh(); resolve(); };
    xhr.send(file);
  });
}
$('choose').onclick = $('import').onclick = () => $('files').click();
$('terms').value = localStorage.getItem('terms') || '';
$('terms').oninput = () => localStorage.setItem('terms',$('terms').value);
$('wordsButton').onclick = () => $('vocab').showModal();
$('wordsDone').onclick = () => $('vocab').close();
$('files').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
document.ondragover = document.ondrop = e => e.preventDefault();
let dragging = 0;
const carriesFiles = e => !$('app').hidden && e.dataTransfer?.types.includes('Files');
document.addEventListener('dragenter',e => { if (carriesFiles(e)) { dragging++; $('app').classList.add('over'); } });
document.addEventListener('dragleave',e => {
  if (carriesFiles(e) && --dragging <= 0) { dragging = 0; $('app').classList.remove('over'); }
});
document.addEventListener('drop',e => {
  dragging = 0;
  $('app').classList.remove('over');
  if (carriesFiles(e)) addFiles(e.dataTransfer.files);
});

let findTimer, findRequest = 0;
async function findAll() {
  clearTimeout(findTimer);
  const q = $('find').value.trim(), request = ++findRequest;
  $('found').hidden = !q;
  $('list').hidden = !!q;
  if (q && picking && !bulk) pickMode(false);
  $('pick').disabled = !!q || !!bulk;
  if (!q) return;
  try {
    const groups = await api('/api/search?q=' + encodeURIComponent(q));
    if (request !== findRequest) return;
    $('found').replaceChildren(...(groups.length ? groups.map(g => {
      const box = node('section','found'), title = node('h3'), count = node('span','num',g.total > g.hits.length ? g.hits.length + ' of ' + g.total : g.total);
      count.title = g.total > g.hits.length ? `${g.total} matches, first ${g.hits.length} shown` : g.total === 1 ? '1 match' : g.total + ' matches';
      title.append(nameIn(node('strong'),g.title),count);
      box.append(title,...g.hits.map(h => {
        const line = button('',() => { wanted = q; open(g.id + '@' + h.id); },'hit');
        const text = node('span');
        text.append(h.before,node('mark','',h.match),h.after);
        line.append(node('span','time',clock(h.start)),node('span','who',h.name),text);
        return line;
      }));
      if (!g.hits.length) box.append(button('Open recording',() => open(g.id),'hit open'));
      return box;
    }) : [node('p','empty found','No recording mentions “' + q + '”')]));
  } catch (err) { fail(err); }
}
$('find').oninput = () => { clearTimeout(findTimer); findTimer = setTimeout(findAll,200); };

let wanted = '', exportNext = '';
const audio = $('audio'), scrollBox = $('scroll');
let created, data, path, people, segments, lines, active = -1, following = true, sampleEnd = null;
let saves = Promise.resolve(), generation = 0;
/** Opens a recording, also when it is the one on screen. */
function open(id) {
  if (location.hash === '#' + id) navigate(); else location.hash = id;
}
window.onhashchange = navigate;
function quiet() {
  audio.onpause = null;
  audio.pause();
  playing(false);
  audio.onpause = paused;
  sampleEnd = null;
}
// MARK: The open recording: its transcript, or how far it is

let loading = false;
function show(pane) {
  $('recorder').hidden = true;
  $('app').hidden = false;
  for (const id of ['reader','state','drop']) $(id).hidden = id !== pane;
}
function closeRecording(pane) {
  quiet();
  audio.removeAttribute('src');
  audio.load();
  data = null;
  if (pane === 'drop') { path = null; setSidebar(true); }   // It has the red button.
  document.title = 'Dialogue Recognition';
  show(pane);
  showList();
}
async function navigate() {
  if (take) return;   // Leaving would cut off the recording on screen.
  const token = ++generation, [id,spot] = location.hash.slice(1).split('@');
  drag?.end();
  clearTimeout(searchTimer);
  $('editor').close();
  if (!audio.paused) keepPlace();
  quiet();
  $('export').open = $('again').open = false;
  setSidebar(localStorage.getItem('sidebar') !== 'off');
  try {
    if (id) {
      loading = true;
      if (!/^\d{8}-\d{6}-[a-zA-Z0-9]{4}$/.test(id)) throw new Error('This recording address is not valid');
      const job = await api('/' + id);
      if (token !== generation) return;
      path = '/' + id;
      localStorage.setItem('open',id);
      if (job.result) openRecording(id,spot,job,token);
      else {
        closeRecording('state');
        document.title = job.meta.title;
        showProgress({...job.meta,progress:job.progress});
      }
    }
  } catch (err) {
    if (token !== generation) return;
    // Stay here if the recording exists; if not, `refresh` goes on with another one.
    path = '/' + id;
    closeRecording('state');
    $('state').dataset.now = '';
    $('stateName').textContent = library.find(job => job.id === id)?.title || '';
    $('stateText').textContent = '';
    $('stateBar').hidden = true;
    $('stateActions').replaceChildren();
    fail(err);
  }
  loading = false;
  refresh();
}
/** A recording without a transcript yet: what is happening to it, and what can be done. */
function showProgress(job) {
  const p = job.progress, busy = ['running','queued'].includes(p.state), prefix = '/' + job.id;
  const act = (text, path, cls, body) => button(text,async e => {
    e.currentTarget.disabled = true;
    try { await api(prefix + path,'POST',body); }
    catch (err) { fail(err); }
    refresh();
  },cls);
  const now = JSON.stringify([job.id,job.title,p]);
  if ($('state').dataset.now === now) return;
  $('state').dataset.now = now;
  $('stateName').textContent = job.title;
  $('stateText').textContent = p.state === 'running' ? [p.message || labels.running,p.eta_seconds != null && spoken(p.eta_seconds) + ' left'].filter(Boolean).join(' · ') :
    p.state === 'queued' ? 'Waiting for another recording to finish' : p.error || labels[p.state];
  $('stateText').className = p.state === 'error' ? 'problem' : '';
  $('stateBar').hidden = p.state !== 'running';
  $('stateBar').value = p.percent || 0;
  $('stateActions').replaceChildren(...(p.state === 'recording' ? [act('End recording','/stop')] : busy ? [act('Cancel','/cancel')] :
    [act('Resume','/resume','primary'),...job.again ? [act('Back to the earlier transcript','/version','',{id:job.again})] : [],button('Move to Trash',() => trash(job.id,job.title))]));
}
async function trash(id, title) {
  if (!await confirmTrash([{title}])) return;
  if (id === opened()) quiet();
  try { await api('/' + id,'DELETE'); }
  catch (err) { fail(err); }
  refresh();
}
$('trash').onclick = () => trash(opened(),$('title').dataset.name);
document.addEventListener('keydown',e => {
  // With ⌘ from anywhere but a text field, without it only in the list.
  if (picking || $('app').hidden || !['Backspace','Delete'].includes(e.key) || e.target.matches('input:not([type=range]),textarea') ||
    document.querySelector('dialog[open]') || !e.metaKey && !document.activeElement.closest('#list')) return;
  const job = library.find(job => job.id === opened());
  if (job && canPick(job)) { e.preventDefault(); trash(job.id,job.title); }
});
function openRecording(id, spot, job, token) {
  data = job.result;
  if (!$('reader').hidden) animate($('reader').querySelector('.layout'),{opacity:[0,1]},180,'ease-out');
  show('reader');
  showList();
  nameIn($('title'),document.title = $('title').title = job.meta.title);
  $('saving').textContent = '';
  created = job.meta.created;
  $('query').value = wanted;
  wanted = '';
  only = null;
  $('uncertain').checked = false;
  $('duration').textContent = clock(data.duration);
  $('seek').max = data.duration;
  $('seek').value = 0;
  $('position').textContent = clock(0);
  audio.src = '/api/jobs' + path + '/audio';
  setSpeed(1);
  const source = job.meta.filename.match(/\.([a-z0-9]{1,5})$/i)?.[1];
  $('export').querySelector('nav').replaceChildren(...FORMATS.flatMap(format => {
    const [key,,hint] = format, link = linkFor(key), a = node('a');
    a.append(...kind(format,source));
    if (hint) {
      const info = node('span','info'), tip = node('small','',hint);
      tip.id = 'tip-' + key;
      tip.role = 'tooltip';
      a.setAttribute('aria-describedby',tip.id);
      info.append(icon('info'),tip);
      info.onclick = e => { e.preventDefault(); e.stopPropagation(); };
      a.append(info);
    }
    a.href = '/api/jobs' + path + '/' + link;
    a.download = '';
    a.dataset.link = link;
    a.onclick = async e => {
      e.preventDefault();
      $('export').open = false;
      await saves;
      if (key === 'mp4' && !await prepared(path,token)) return;
      if (token === generation) window.location.assign(a.href);
    };
    return key === 'docx' ? [node('hr'),a] : [a];
  }));
  offerVersions(job.versions);
  known = job.meta;
  draw();
  scrollBox.scrollTop = 0;
  follow(true);
  if (!document.activeElement.closest('#library')) scrollBox.focus({preventScroll:true});
  wave(id,'').then(() => { if (token === generation) drawMap(); }).catch(() => {});
  const target = data.segments[spot];
  let begin = target ? target.start : remembered(id);
  if (begin < 5 && !target || begin > data.duration - 5) begin = 0;
  if (begin) audio.addEventListener('loadedmetadata',() => {
    if (token === generation && audio.currentTime === 0) audio.currentTime = begin;
  },{once:true});
  if (begin && !target) segments[nearest(begin)]?.scrollIntoView({block:'center'});
  if (target) {
    const i = matches.findIndex(m => segments[spot].contains(m[0]));
    if (i >= 0) selectMatch(i - selected);
    else segments[spot].scrollIntoView({block:'center'});
    follow(true);
  }
  if (exportNext) $('export').querySelector(`[data-link="${exportNext}"]`).click();
  exportNext = '';
}
// MARK: Recognizing again, and the transcripts there are of a recording

let known;   // What the open recording was recognized with.
const speakerCount = n => n === 1 ? '1 speaker' : n + ' speakers';
function offerVersions(versions) {
  const label = versions.length ? 'Recognize again, or go back to an earlier transcript' : 'Recognize again', top = $('again').firstElementChild;
  top.title = label;
  top.setAttribute('aria-label',label);
  $('again').querySelector('nav').replaceChildren(button('Recognize again…',askAgain),node('hr'),...versions.map(version => {
    const b = button('',() => { $('again').open = false; if (!version.current) switchTo('/version',{id:version.id}); });
    b.setAttribute('role','menuitemradio');
    b.setAttribute('aria-checked',String(version.current));
    b.append(icon('check'),node('span','',day(version.made)),node('span','ending',speakerCount(version.people)));
    return b;
  }));
}
// With one transcript there is nothing to choose, so the button asks at once.
$('again').firstElementChild.onclick = e => {
  if ($('again').querySelector('nav').children.length > 2) return;
  e.preventDefault();
  askAgain();
};
function askAgain() {
  $('again').open = false;
  $('voices').value = known.voices || '';
  $('redo').showModal();
  $('voices').focus();
}
$('redoCancel').onclick = () => $('redo').close();
$('redoForm').onsubmit = e => {
  e.preventDefault();
  $('redo').close();
  switchTo('/again',{voices:Number($('voices').value) || null,words:[...known.hotwords || [],$('terms').value].join('\n').slice(0,3000)});
};
/** Leaves the transcript on screen for another one, once its last edit is saved. */
async function switchTo(action, body) {
  const target = path;
  await saves;
  try { await api(target + action,'POST',body); }
  catch (err) { return fail(err); }
  if (path === target) navigate();
}
/** Changes the title or date of any recording, open or not. */
async function change(id, patch) {
  const here = id === opened() && !$('reader').hidden;
  try {
    if (here) await save(patch); else await api('/' + id + '/edits','PUT',patch);
    if (here && id === opened()) {
      if (patch.title) nameIn($('title'),document.title = $('title').title = patch.title);
      if (patch.created) { created = patch.created; showFacts(); }
    }
    refresh();
  } catch (err) { fail(err); }
}
async function renameJob(id, old) {
  const title = (await question({title:'Rename recording',action:'Rename',text:old}))?.trim();
  if (title && title !== old) change(id,{title});
}
async function redate(id, old) {
  const date = await question({title:'Change date and time',detail:'The list is sorted by this date.',action:'Change',date:new Date(old).getTime()});
  if (date !== null) change(id,{created:date});
}
$('rename').onclick = () => renameJob(opened(),$('title').dataset.name);

// MARK: The menu of a recording in the list. In a browser, its own menu stays.

const choices = {
  again:async job => { if (job.id !== opened()) { open(job.id); await arrived(job.id); } askAgain(); },
  rename:job => renameJob(job.id,job.title),
  date:job => redate(job.id,job.created),
  select:job => { if (!picking) pickMode(true); picked.add(lastPicked = job.id); showPicker(); },
  trash:job => trash(job.id,job.title),
  resume:job => order(job,'/resume'), cancel:job => order(job,'/cancel'),
  saveAll:() => $('pickSave').click(), trashAll:() => $('pickTrash').click(), selectNone:() => pickMode(false)
};
const order = (job, path) => api('/' + job.id + path,'POST').catch(fail).then(refresh);
/** Waits until a recording's transcript is on screen. */
async function arrived(id) {
  for (let i = 0; i < 100 && (loading || path !== '/' + id || $('reader').hidden); i++) await new Promise(done => setTimeout(done,50));
}
function menuFor(job) {
  const item = (id,title,symbol,more) => ({id,title,symbol,...more}), state = job.progress.state;
  if (picking && picked.has(job.id) && picked.size > 1) return [
    item('saveAll',`Export ${picked.size} Recordings…`,'square.and.arrow.up',{off:$('pickSave').disabled}),item('selectNone','Cancel Selection','xmark'),null,
    item('trashAll',`Move ${picked.size} Recordings to Trash`,'trash')];
  const source = job.filename.match(/\.([a-z0-9]{1,5})$/i)?.[1];
  return [
    ...state === 'done' ? [item('again','Recognize Again…','arrow.clockwise')] : canPick(job) ? [item('resume','Resume','arrow.clockwise')] : [item('cancel','Cancel','xmark')],
    item('rename','Rename…','pencil'),item('date','Change Date…','calendar'),...canPick(job) ? [null] : [],
    ...state === 'done' ? [item('','Export','square.and.arrow.up',{items:FORMATS.map(([key,name]) => {
      const ending = key === 'm4a' ? source : key;
      return item('export ' + key,name.replace(/ [a-z]/g,c => c.toUpperCase()) + (ending ? ` (.${ending.toLowerCase()})` : ''),symbols[key]);
    })})] : [],
    ...canPick(job) ? [item('select','Select','checkmark.circle'),null,item('trash','Move to Trash','trash')] : []];
}
const symbols = {mp4:'film',srt:'captions.bubble',m4a:'waveform',docx:'w.square',txt:'doc.plaintext',md:'m.square',html:'globe'};
$('list').addEventListener('contextmenu',async e => {
  const id = e.target.closest('.entry')?.dataset.job, job = library.find(one => one.id === id);
  if (!shell || !job) return;
  e.preventDefault();
  if (bulk || job.progress.state === 'recording') return;
  $('list').dataset.aimed = id;
  entryOf(id).classList.add('aimed');
  const pick = await shell.postMessage({do:'menu',x:e.clientX,y:e.clientY,items:menuFor(job)});
  delete $('list').dataset.aimed;
  document.querySelector('.aimed')?.classList.remove('aimed');
  if (!pick || !library.some(one => one.id === id)) return;
  const [what,format] = pick.split(' ');
  if (what !== 'export') return choices[what](job);
  const link = linkFor(format);   // Saved the way the Export menu does it, which another recording has to be open for.
  if (id === opened() && !$('reader').hidden) return $('export').querySelector(`[data-link="${link}"]`).click();
  exportNext = link;
  open(id);
});
document.addEventListener('click',e => {
  for (const menu of document.querySelectorAll('.menu[open]')) if (!menu.contains(e.target)) menu.open = false;
});

async function prepared(target,token) {
  try {
    $('saving').textContent = 'Preparing file…';
    while (token === generation) if ((await api(target + '/package','POST')).ready) return true;
  } catch (err) { if (token === generation) fail(err); }
  finally { if (token === generation) $('saving').textContent = ''; }
  return false;
}
function save(patch) {
  const token = generation, target = path;
  $('saving').textContent = 'Saving…';
  const work = saves.then(async () => {
    await api(target + '/edits','PUT',patch);
    const latest = await api(target);
    if (token !== generation) return;
    data = latest.result;
    draw();
    $('saving').textContent = 'Saved';
  });
  saves = work.catch(() => {
    if (token === generation) $('saving').textContent = 'Not saved';
  });
  return work;
}
function draw() {
  people = new Map();
  const byId = new Map();
  for (const speaker of data.speakers) {
    if (!people.has(speaker.name))
      people.set(speaker.name,{name:speaker.name,ids:[],seconds:0,tone:'tone' + people.size % 6});
    const person = people.get(speaker.name);
    person.seconds += speaker.seconds;
    person.ids.push(speaker.id);
    byId.set(speaker.id,person);
  }
  for (const s of data.segments) {
    const person = byId.get(s.speaker), old = person.sample;
    if (!old || (old.uncertain && !s.uncertain) ||
        (!!old.uncertain === !!s.uncertain && s.end-s.start > old.end-old.start)) person.sample = s;
  }
  $('suggestions').replaceChildren(...Array.from(people.keys(),name => new Option(name,name)));
  // A previous blur-save can finish while the next name is already being typed.
  const draft = document.activeElement;
  const speakerId = draft.dataset.speaker;
  $('people').replaceChildren(...Array.from(people.values(),personCard));
  if (speakerId) {
    const next = Array.from($('people').querySelectorAll('input'))
      .find(input => input.dataset.speaker === speakerId);
    if (next) {
      next.value = draft.value;
      next.focus({preventScroll:true});
      next.setSelectionRange(draft.selectionStart,draft.selectionEnd);
    }
  }
  $('warnings').replaceChildren(...(data.warnings || []).map(w =>
    button(clock(w.start) + '  ' + w.message,() => jump(w.start),'warn')));
  const doubts = data.segments.filter(s => s.uncertain).length;
  $('amount').textContent = doubts;
  $('review').hidden = !doubts;
  showFacts();
  drawText();
}
const showFacts = () => { $('facts').textContent = [spoken(data.duration),speakerCount(people.size),day(created)].join(' · '); };
function personCard(person) {
  const card = node('div','person' + (only === person.name ? ' solo' : '')), line = node('div','line'), input = node('input');
  input.value = person.name;
  input.dataset.speaker = person.ids[0];
  input.maxLength = 120;
  input.setAttribute('aria-label','Name of ' + person.name);
  input.setAttribute('list','suggestions');
  input.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') { input.value = person.name; input.blur(); }
  };
  input.onblur = () => {
    const name = input.value.trim();
    if (!name || name === person.name) { input.value = person.name; return; }
    save({names:Object.fromEntries(person.ids.map(id => [id,name]))})
      .catch(err => fail('The name was not saved. ' + err.message));
  };
  line.append(node('span','dot ' + person.tone),input);
  const info = node('div','person-info'), s = person.sample;
  info.append(node('span','num',spoken(person.seconds)));
  if (person.ids.length > 1) info.append(iconButton('split','Undo merge',() => {
    save({names:Object.fromEntries(person.ids.map(id => [id,'']))}).catch(fail);
  },'small'));
  if (people.size > 1) {
    const solo = iconButton('filter',only === person.name ? 'Show everyone' : 'Show only this speaker',() => {
      only = only === person.name ? null : person.name;
      follow(false);
      draw();
      scrollBox.scrollTop = 0;
    },'small');
    solo.setAttribute('aria-pressed',String(only === person.name));
    info.append(solo);
  }
  const sample = iconButton('sound','Play a sample',() => jump(s.start,s.end),'small');
  sample.disabled = !s;
  info.append(sample);
  const share = node('div','share ' + person.tone), part = node('i');
  part.style.width = 100 * person.seconds / Math.max(1,...Array.from(people.values(),p => p.seconds)) + '%';
  share.append(part);
  card.append(line,info,share);
  return card;
}

// A strip above the slider shows who speaks when.
function drawMap() {
  const map = $('map'), wide = map.clientWidth;
  if (!data || !wide) return;
  const tones = new Map(), quiet = colour('line'), order = Array.from(people.values());
  order.forEach((person,i) => tones.set(i,only === null || only === person.name ? tone(person.tone.slice(4)) : quiet));
  if (mapped.data !== data) {
    // Edits change who speaks when, so take that from the page and only the loudness from the server.
    const numbers = new Map(order.flatMap((person,i) => person.ids.map(id => [id,i])));
    mapped = {data,spans:data.segments.map(s => [s.start / data.duration,s.end / data.duration,numbers.get(s.speaker)])};
  }
  const done = audio.currentTime / data.duration;
  drawBars(map,{levels:waves.get(path.slice(1))?.levels,spans:mapped.spans},wide,map.clientHeight,1,1,
    (who,at) => [who < 0 ? quiet : tones.get(who),at <= done || who < 0 ? 1 : .5]);
}
let mapped = {};
new ResizeObserver(drawMap).observe($('map'));
matchMedia('(prefers-color-scheme:dark)').addEventListener('change',drawMap);

function drawText() {
  const filter = $('uncertain').checked;
  if (!people.has(only)) only = null;
  const fragment = document.createDocumentFragment();
  lines = [];
  segments = [];
  active = -1;
  for (const para of data.paragraphs) {
    const ids = para.ids.filter(id => !filter || data.segments[id].uncertain);
    if (!ids.length || (only !== null && para.name !== only)) continue;
    const block = node('article','para'), line = node('div','by'), body = node('p');
    const start = data.segments[ids[0]].start;
    const stamp = button(clock(start),() => jump(start),'timestamp time');
    stamp.title = 'Play from here';
    line.append(node('strong',people.get(para.name).tone,para.name),stamp);
    let text = '';
    const pieces = [];
    for (const id of ids) {
      const s = data.segments[id];
      const wrap = node('span','seg' + (s.uncertain ? ' dotted' : '') + (s.text ? '' : ' blank'));
      if (s.uncertain) wrap.title = 'Speaker needs review';
      const part = (text ? (filter ? ' ' : s.prefix) : '') + s.text;
      const span = node('span','',part);
      span.onclick = () => {
        // A finger cannot hover, so its tap also shows the pencil.
        document.querySelector('.tapped')?.classList.remove('tapped');
        wrap.classList.add('tapped');
        if (getSelection().isCollapsed) jump(s.start);
      };
      const anchor = node('span','edit-anchor');
      const edit = iconButton('pencil','Edit text or speaker',() => openEditor(s),'edit');
      anchor.append(edit);
      wrap.append(span,anchor);
      body.append(wrap);
      pieces.push({span,part,offset:text.length});
      text += part;
      segments[id] = wrap;
    }
    lines.push({text,pieces});
    block.append(line,body);
    fragment.append(block);
  }
  if (!lines.length) fragment.append(node('p','empty',filter || only !== null ? 'Nothing matches this filter' : 'No speech was recognized'));
  $('transcript').replaceChildren(fragment);
  search(false);
  updatePosition(false);
  drawMap();
}
$('uncertain').onchange = () => { follow(false); drawText(); scrollBox.scrollTop = 0; };

let editing;
function openEditor(s) {
  audio.pause();
  editing = s;
  $('editError').textContent = '';
  $('text').value = s.text;
  $('speaker').replaceChildren(...Array.from(people.values(),p => {
    const selected = p.ids.includes(s.speaker);
    return new Option(p.name, selected ? s.speaker : p.ids[0],false,selected);
  }));
  $('editor').showModal();
}
$('dismiss').onclick = () => $('editor').close();
$('editForm').onsubmit = async e => {
  e.preventDefault();
  $('save').disabled = true;
  try {
    await save({segments:{[editing.id]:{speaker:$('speaker').value,text:$('text').value}}});
    $('editor').close();
    segments[editing.id]?.querySelector('button').focus({preventScroll:true});
  } catch (err) { $('editError').textContent = 'Not saved. ' + err.message; }
  finally { $('save').disabled = false; }
};

let only = null, matches = [], marked = [], selected = -1, searchTimer;
function search(move) {
  clearTimeout(searchTimer);
  for (const piece of marked) piece.span.textContent = piece.part;
  marked = [];
  matches = [];
  selected = -1;
  const q = $('query').value.trim();
  if (q) {
    const escaped = Array.from(q,c => '\\^$.*+?()[]{}|'.includes(c) ? '\\' + c : c).join('');
    const pattern = new RegExp(escaped,'giu');
    for (const line of lines) {
      const hits = Array.from(line.text.matchAll(pattern),m =>
        ({start:m.index,end:m.index + m[0].length,marks:[]}));
      if (!hits.length) continue;
      let index = 0;
      for (const piece of line.pieces) {
        const {offset,part,span} = piece;
        let cursor = 0;
        while (index < hits.length && hits[index].start < offset + part.length) {
          const hit = hits[index];
          const start = Math.max(0, hit.start - offset), end = Math.min(part.length,hit.end - offset);
          if (!cursor) { marked.push(piece); span.replaceChildren(); }
          const mark = node('mark','',part.slice(start,end));
          span.append(part.slice(cursor,start),mark);
          hit.marks.push(mark);
          cursor = end;
          if (hit.end > offset + part.length) break;
          index++;
        }
        if (cursor) span.append(part.slice(cursor));
      }
      for (const hit of hits) matches.push(hit.marks);
    }
  }
  $('prev').disabled = $('next').disabled = !matches.length;
  $('count').textContent = q ? '0/0' : '';
  if (matches.length) selectMatch(1,move);
}
function selectMatch(step, move = true) {
  if (!matches.length) return;
  matches[selected]?.forEach(el => el.classList.remove('selected'));
  selected = (selected + step + matches.length) % matches.length;
  matches[selected].forEach(el => el.classList.add('selected'));
  $('count').textContent = (selected + 1) + '/' + matches.length;
  if (move) {
    follow(false);
    matches[selected][0].scrollIntoView({block:'center'});
  }
}
$('query').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => search(true),130);
};
$('query').onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing) selectMatch(e.shiftKey ? -1 : 1);
};
$('prev').onclick = () => selectMatch(-1);
$('next').onclick = () => selectMatch(1);

function follow(on) {
  following = on;
  $('follow').hidden = on;
}
function nearest(time) {
  let lo = 0, hi = data.segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (data.segments[mid].start <= time) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0,lo - 1);
}
function returnTo(time) {
  follow(true);
  if (!segments[nearest(time)]) {
    $('uncertain').checked = false;
    only = null;
    draw();
  }
  segments[nearest(time)]?.scrollIntoView({block:'center'});
}
function play() {
  audio.play().catch(err => {
    if (err.name !== 'AbortError') fail('The recording could not be played.');
  });
}
function jump(time,end = null) {
  sampleEnd = end;
  audio.currentTime = Math.max(0,Math.min(time,data.duration));
  returnTo(audio.currentTime);
  play();
}
function toggle() {
  if (audio.paused) play();
  else audio.pause();
}
function updatePosition(auto) {
  if (!data) return;
  const t = audio.currentTime;
  if (sampleEnd !== null && t >= sampleEnd) { audio.pause(); sampleEnd = null; }
  $('position').textContent = clock(t);
  $('seek').value = t;
  drawMap();
  const i = nearest(t), s = data.segments[i];
  const current = s && t >= s.start && t < s.end ? i : -1;
  if (current === active) return;
  segments[active]?.classList.remove('current');
  active = current;
  const el = segments[active];
  if (!el) return;
  el.classList.add('current');
  if (following && auto && !audio.paused) {
    const box = scrollBox.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (r.top < box.top + 10 || r.bottom > box.bottom - 45) el.scrollIntoView({block:'center'});
  }
}
audio.ontimeupdate = () => { updatePosition(true); if (Date.now() - kept > 5000) keepPlace(); };
function playing(on) {
  $('play').querySelector('use').setAttribute('href',on ? '#i-pause' : '#i-play');
  $('play').setAttribute('aria-label',on ? 'Pause' : 'Play');
}
audio.onplay = () => playing(true);
function paused() { playing(false); keepPlace(); }
audio.onpause = paused;
let kept = 0;
function keepPlace() {
  if (data && path && audio.currentTime > 0) localStorage.setItem('at-' + path.slice(1),Math.floor(audio.currentTime));
  kept = Date.now();
}
audio.onended = () => { sampleEnd = null; };
$('play').onclick = toggle;
$('follow').onclick = () => returnTo(audio.currentTime);
$('seek').oninput = () => {
  sampleEnd = null;
  audio.currentTime = Number($('seek').value);
  if (following) returnTo(audio.currentTime);
};
/** A speed as shown: the sign is a separate piece, because the font draws it lower than the digits. */
const times = value => [String(value),node('span','times','×')];
function setSpeed(value) {
  audio.playbackRate = value;
  $('rate').replaceChildren(...times(value));
  $('rate').setAttribute('aria-label',`Speed ${value}×`);
  for (const b of speeds) b.setAttribute('aria-checked',b.value === String(value));
}
const speeds = [.75,1,1.25,1.5,2].map(value => {
  const b = node('button');
  b.append(...times(value));
  b.role = 'menuitemradio';
  b.value = value;
  b.onclick = () => { setSpeed(value); $('speed').open = false; };
  return b;
});
$('speed').querySelector('nav').append(...speeds);
setSpeed(1);
function skip(seconds) {
  sampleEnd = null;
  audio.currentTime = Math.max(0,Math.min(data.duration,audio.currentTime + seconds));
  returnTo(audio.currentTime);
}
$('rewind').onclick = () => skip(-5);
$('forward').onclick = () => skip(5);
for (const type of ['wheel','touchmove']) {
  scrollBox.addEventListener(type,() => follow(false),{passive:true});
}
scrollBox.onpointerdown = e => {
  if (e.offsetX >= scrollBox.clientWidth || e.target === scrollBox) follow(false);
};
function focusSearch(all = $('reader').hidden) {
  if ($('app').hidden) return;
  if (all) toggleSidebar(true);
  const box = all ? $('find') : $('query');
  box.focus();
  box.select();
}
document.addEventListener('keydown',e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && !$('editor').open) {
    e.preventDefault();
    focusSearch(e.shiftKey || undefined);
  }
  if ($('app').hidden || $('reader').hidden || document.querySelector('dialog[open]') || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
  const menu = document.querySelector('.menu[open]');
  if (menu) {   // Arrows, Space, Return and Esc work as in the system's menus.
    const items = [...menu.querySelectorAll('nav a,nav button')], at = items.indexOf(document.activeElement);
    if (e.key === 'Escape') menu.open = false;
    else if (e.key === 'ArrowDown') items[(at + 1) % items.length].focus();
    else if (e.key === 'ArrowUp') items[at < 1 ? items.length - 1 : at - 1].focus();
    else if (e.code === 'Space' && at >= 0) items[at].click();
    else return;
    e.preventDefault();
    return;
  }
  if (e.target.matches('input:not([type=range]),textarea,select,[contenteditable]')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) toggle();
  } else if (['ArrowLeft','ArrowRight'].includes(e.key) && !e.target.matches('input')) {
    e.preventDefault();
    skip(e.key === 'ArrowLeft' ? -5 : 5);
  } else if (['PageUp','PageDown','Home','End','ArrowUp','ArrowDown'].includes(e.key)) follow(false);
});
