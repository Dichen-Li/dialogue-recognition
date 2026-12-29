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
  const svg = $('back').firstElementChild.cloneNode(true);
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

// MARK: The window's bar

const shell = window.webkit?.messageHandlers?.window;
/** The app says how much room its three buttons take. The bar keeps its size when the page is zoomed. */
let unit = 1;
function fitWindow(room, zoom) {
  unit = 1 / zoom;
  document.documentElement.style.setProperty('--room',room + 'px');
  document.documentElement.style.setProperty('--unit',unit);
  document.querySelectorAll('.bar').forEach(bar => bar.style.zoom = unit);
}
// The page covers the title bar, so its empty parts do what a title bar does.
if (shell) document.addEventListener('mousedown',e => {
  if (e.button || e.clientY > 52 * unit || document.querySelector('dialog[open]') || e.target.closest('button,input,select,label,.field,details,#error')) return;
  e.preventDefault();
  document.activeElement.blur();
  shell.postMessage({do:e.detail === 2 ? 'double' : 'drag'});
});

/** Changes the screen: 'in' and 'back' move it sideways, 'swap' only fades. The screens themselves move,
    because the browser's own picture of a transcript of several hours comes out empty. */
let settle = () => {};
function turn(way, change) {
  settle();
  if (!way || document.hidden || matchMedia('(prefers-reduced-motion:reduce)').matches) return change();
  const time = {duration:380,easing:'cubic-bezier(.3,.45,.1,1)',fill:'both'};
  if (way === 'swap') {
    change();
    $('reader').querySelector('.layout').animate({opacity:[0,1]},{duration:180,easing:'ease-out'});
    return;
  }
  const home = $('home'), reader = $('reader'), leaving = way === 'in' ? home : reader;
  leaving.classList.add('leaving');   // Still drawn, although it is already hidden for everything else.
  // Nothing can be clicked meanwhile. (Making the page inert would restyle thousands of passages first.)
  const cover = node('div','cover'), moves = [];
  document.body.append(cover);
  settle = () => {
    settle = () => {};
    clearTimeout(end);
    leaving.classList.remove('leaving');
    cover.remove();
    moves.forEach(move => move.cancel());
  };
  const end = setTimeout(() => settle(),time.duration + 60);   // A covered window draws nothing, so do not wait for its frames.
  try { change(); } catch (err) { settle(); throw err; }
  // Written out for each direction: played in reverse, the browser draws only half as many frames.
  const slide = (screen, from, to, fade) => {
    const bar = screen.querySelector('.bar');
    // The bar stays where it is while its screen moves, and only fades.
    moves.push(screen.animate({transform:[`translateX(${from}%)`,`translateX(${to}%)`]},time),
      bar.animate({transform:[`translateX(${-from}%)`,`translateX(${-to}%)`]},time),
      bar.animate({opacity:fade},{...time,duration:200,easing:'linear'}));
  };
  if (way === 'in') { slide(reader,100,0,[0,1]); slide(home,0,-26,[1,0]); }
  else { slide(reader,0,100,[1,0]); slide(home,-26,0,[0,1]); }
}

// Where each recording was left, so hours of audio need not be found again.
function remembered(id) { return Number(localStorage.getItem('at-' + id)) || 0; }

let timer, listRequest = 0, listed = '';
const labels = {recording:'Recording', queued:'Waiting', running:'Transcribing', done:'Done', canceled:'Canceled',
  error:'Failed', interrupted:'Interrupted'};
function meter(percent) {
  const bar = node('progress');
  bar.max = 100;
  bar.value = percent || 0;
  bar.setAttribute('aria-label','Progress');
  return bar;
}
function statusBlock(left, right, percent) {
  const box = node('div','job-status'), line = node('div');
  line.append(node('span','',left),node('span','num',right));
  box.append(line);
  if (percent != null) box.append(meter(percent));
  return box;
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
const watching = new IntersectionObserver(seen => {
  for (const {target,isIntersecting} of seen) if (isIntersecting) { watching.unobserve(target); fillThumb(target); }
});
let measuring = Promise.resolve();
function thumb(job) {
  const canvas = node('canvas','thumb'), version = '|' + (job.people || []).join('|');
  canvas.setAttribute('aria-hidden','true');
  canvas.dataset.id = job.id;
  canvas.dataset.version = version;
  paintThumb(canvas);
  if (job.progress.state === 'done' && !waves.has(job.id + version)) watching.observe(canvas);
  return canvas;
}
function paintThumb(canvas) {
  const found = waves.get(canvas.dataset.id + canvas.dataset.version), quiet = colour('line');
  drawBars(canvas,found,116,34,1,1,who => [who < 0 ? quiet : tone(who),1]);
}
function fillThumb(canvas) {
  measuring = measuring.then(async () => {
    if (!canvas.isConnected) return;
    await wave(canvas.dataset.id,canvas.dataset.version);
    // The list may have been drawn again while waiting.
    for (const el of document.querySelectorAll('.thumb')) if (el.dataset.id === canvas.dataset.id) paintThumb(el);
  }).catch(() => {});
}

function row(title, subtitle, open) {
  const el = node('article','job'), info = node('div','job-info');
  info.append(nameIn(open ? button('',open,'name') : node('strong','name'),title),node('p','',subtitle));
  el.append(info);
  return el;
}
function jobRow(job) {
  const p = job.progress, done = p.state === 'done';
  const busy = ['running','queued'].includes(p.state);
  const heard = done ? remembered(job.id) : 0;
  let detail = day(job.created);
  if (done) detail = (job.people.length > 4 ? job.people.length + ' speakers' : job.people.join(', ')) +
    (heard > 5 ? ' · Listened to ' + clock(heard) : '');
  if (p.error) detail = p.error;
  const el = row(job.title,detail,!busy && p.state !== 'recording' && (e => openOrPick(e,job)));
  if (p.error) el.querySelector('p').className = 'problem';
  el.dataset.job = job.id;
  el.prepend(node('span','tick'),thumb(job));
  el.querySelector('.tick').append(icon('check'));
  const actions = node('div','line'), prefix = '/' + job.id;
  function action(name, label, path, method = 'POST') {
    return iconButton(name,label,async e => {
      if (method === 'DELETE' && !confirm('Move “' + job.title + '” and its transcript to the Trash?')) return;
      e.currentTarget.disabled = true;
      try { await api(prefix + path,method); }
      catch (err) { fail(err); }
      refresh();
    },method === 'DELETE' ? 'trash' : '');
  }
  if (done) {
    el.classList.add('ready');
    el.append(node('span','num',spoken(job.duration)),node('span','num',day(job.created)));
  } else if (busy) {
    const left = p.state === 'running' ? p.message || labels.running : labels.queued;
    const right = p.eta_seconds != null && p.state === 'running' ? spoken(p.eta_seconds) + ' left' :
      p.state === 'running' ? Math.floor(p.percent || 0) + '%' : '';
    el.append(statusBlock(left,right,p.state === 'running' ? p.percent : null));
  } else el.append(statusBlock(labels[p.state],''));
  if (p.state === 'recording') actions.append(action('close','End recording','/stop'));
  else if (busy) actions.append(action('close','Cancel','/cancel'));
  else {
    if (!done) actions.append(action('retry','Resume','/resume'));
    actions.append(action('trash','Move to Trash','','DELETE'));
  }
  el.append(actions);
  showPicked(el);
  return el;
}

// MARK: Several recordings at once

let library = [], picking = false, lastPicked = null, bulk = null;
const picked = new Set();
const canPick = job => !['running','queued','recording'].includes(job.progress.state);
const chosen = () => library.filter(job => picked.has(job.id));
const several = n => n === 1 ? '1 recording' : n + ' recordings';
function openOrPick(e, job) {
  if (!picking && !e.metaKey && !e.shiftKey) { if (job.progress.state === 'done') location.hash = job.id; return; }
  if (bulk) return;
  if (!picking) pickMode(true);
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
  $('home').classList.toggle('picking',on);
  $('pick').textContent = on ? 'Done' : 'Select';
  showPicker();
}
function showPicked(el) {
  const name = el.querySelector('button.name'), on = picked.has(el.dataset.job);
  el.classList.toggle('picked',on);
  if (!name) return;
  if (picking) { name.setAttribute('role','checkbox'); name.setAttribute('aria-checked',String(on)); }
  else { name.removeAttribute('role'); name.removeAttribute('aria-checked'); }
}
function showPicker() {
  const n = picked.size, all = library.filter(canPick).length, ready = chosen().filter(job => job.progress.state === 'done').length;
  $('picker').hidden = !picking;
  $('record').hidden = picking;
  $('picked').textContent = bulk ? bulk.text : n ? n + ' selected' : 'Select recordings';
  $('pickAll').textContent = n && n === all ? 'Select none' : 'Select all';
  for (const id of ['pickAll','pickSave','pickTrash']) $(id).hidden = !!bulk;
  $('pickStop').hidden = !bulk?.stoppable;
  $('pick').disabled = !!bulk || !$('found').hidden;
  $('pickSave').disabled = !ready;
  $('pickTrash').disabled = !n;
  document.querySelectorAll('#jobs .job').forEach(showPicked);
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
$('pickTrash').onclick = async () => {
  const jobs = chosen();
  if (!jobs.length || bulk) return;
  if (!confirm(jobs.length === 1 ? 'Move “' + jobs[0].title + '” and its transcript to the Trash?' :
    `Move ${jobs.length} recordings and their transcripts to the Trash?`)) return;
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
  if (!picking || $('home').hidden || bulk || document.querySelector('dialog[open]') || e.target.matches('input,textarea')) return;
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
    longest:() => jobs.sort((a,b) => lengthOf(a) === lengthOf(b) ? 0 : lengthOf(b) - lengthOf(a))};
  return by[$('sort').value]?.() || jobs;
}
$('sort').value = localStorage.getItem('sort') || 'newest';
if (!$('sort').value) $('sort').value = 'newest';
$('sort').onchange = () => { localStorage.setItem('sort',$('sort').value); refresh(); };

const sidebarShown = () => !$('reader').hidden && $('reader').classList.contains('side');
async function refresh() {
  clearTimeout(timer);
  if ($('home').hidden && !sidebarShown()) return;
  const request = ++listRequest;
  try {
    const jobs = arrange(await api(''));
    if (request !== listRequest || $('home').hidden && !sidebarShown()) return;
    // Keep looking even when nothing is running: the command line adds recordings too.
    timer = setTimeout(refresh,jobs.some(job => ['queued','running'].includes(job.progress.state)) ? 1500 : 4000);
    library = jobs;
    if ($('home').hidden) showSidebar(); else showJobs(jobs);
  } catch (err) { fail('Could not load the recordings. Reload the page, or reopen the app.'); }
}
function showJobs(jobs) {
  for (const id of picked) if (!jobs.some(job => job.id === id && canPick(job))) picked.delete(id);
  if (picking && !jobs.length) pickMode(false);
  $('pick').hidden = !jobs.length;
  $('sortBox').hidden = jobs.length < 2;
  const state = JSON.stringify([jobs,jobs.map(job => remembered(job.id))]);
  if (state === listed && $('jobs').children.length === jobs.length) return;
  listed = state;
  $('total').textContent = jobs.length ? several(jobs.length) : '';
  $('drop').hidden = jobs.length > 0;
  $('hint').hidden = !jobs.length;
  const focused = document.activeElement;
  const rowId = focused.closest('#jobs [data-job]')?.dataset.job;
  $('jobs').replaceChildren(...jobs.map(jobRow));
  showPicker();
  if (rowId) {
    const previous = Array.from($('jobs').children).find(el => el.dataset.job === rowId);
    const buttons = Array.from(previous?.querySelectorAll('button') || []);
    (buttons.find(b => b.title === focused.title) || buttons[0])?.focus({preventScroll:true});
  }
}

// MARK: The sidebar: the other recordings, next to the open one

let entries = '', entryFor;
function showSidebar() {
  const open = path?.slice(1), state = JSON.stringify([open,library]);
  if (state === entries) return;
  const moved = entryFor !== open, focused = document.activeElement.closest('#list button')?.dataset.job;
  entries = state;
  entryFor = open;
  $('list').replaceChildren(...library.map(job => {
    const p = job.progress, el = button('',() => { if (job.id !== path.slice(1)) location.hash = job.id; },'entry');
    el.dataset.job = job.id;
    el.disabled = p.state !== 'done';
    if (job.id === open) el.setAttribute('aria-current','true');
    el.append(nameIn(node('strong'),job.title),node('span','num',p.state === 'done' ? shortDay(job.created) + ' · ' + spoken(job.duration) :
      labels[p.state] + (p.state === 'running' ? ' ' + Math.floor(p.percent || 0) + '%' : '')));
    el.title = job.title;
    return el;
  }));
  if (moved) $('list').querySelector('[aria-current]')?.scrollIntoView({block:'nearest'});
  if (focused) Array.from($('list').children).find(el => el.dataset.job === focused)?.focus({preventScroll:true});
}
const shortDay = date => new Date(date).toLocaleDateString('en-US',{month:'short',day:'numeric',...(new Date(date).getFullYear() !== new Date().getFullYear() && {year:'numeric'})});
$('list').onkeydown = e => {
  if (!['ArrowUp','ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  e.stopPropagation();
  const all = Array.from($('list').querySelectorAll('button:not(:disabled)'));
  const next = all[all.indexOf(document.activeElement) + (e.key === 'ArrowUp' ? -1 : 1)];
  if (next) { next.focus(); next.click(); }
};
function toggleSidebar(on = !$('reader').classList.contains('side')) {
  if ($('reader').hidden) return;
  localStorage.setItem('sidebar',on ? 'on' : '');
  holdPlace();
  setSidebar(on);
  if (on) refresh();
}
function setSidebar(on) {
  $('reader').classList.toggle('side',on);
  $('library').inert = !on;
  $('side').setAttribute('aria-expanded',String(on));
  tellShell();
}
/** The app's View menu follows this. */
const tellShell = () => shell?.postMessage({do:'sidebar',...(!$('reader').hidden && {shown:sidebarShown()})});
$('side').onclick = () => toggleSidebar();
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

let uploading = Promise.resolve();
const stem = name => name.replace(/\.[^.]*$/,'').normalize('NFC');
function addFiles(files) {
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
  for (const file of media) {
    const el = row(file.name,'Waiting to import');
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
      await upload(file,words,el,token);
    }).catch(err => { el.remove(); fail(err); });
  }
}
function upload(file,words,el,token) {
  return new Promise(resolve => {
    const status = statusBlock('Importing','0%',0), bar = status.lastChild, label = status.querySelector('.num');
    const xhr = new XMLHttpRequest(), actions = node('div','line');
    actions.append(iconButton('close','Cancel',() => xhr.abort()));
    el.querySelector('p').textContent = token ? 'With its transcript' : '';
    el.append(status,actions);
    xhr.open('POST','/api/jobs');
    xhr.setRequestHeader('X-Requested-With','transcriber');
    xhr.setRequestHeader('X-Filename',encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Hotwords',encodeURIComponent(words));
    if (token) xhr.setRequestHeader('X-Transcript',token);
    xhr.responseType = 'json';
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) {
        bar.value = e.loaded * 100 / e.total;
        label.textContent = Math.floor(bar.value) + '%';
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
$('wordsButton').onclick = () => {
  const open = $('vocab').hidden;
  $('vocab').hidden = !open;
  $('wordsButton').setAttribute('aria-expanded',String(open));
  if (open) $('terms').focus();
};
$('files').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
document.ondragover = document.ondrop = e => e.preventDefault();
let dragging = 0;
const carriesFiles = e => !$('home').hidden && e.dataTransfer?.types.includes('Files');
document.addEventListener('dragenter',e => { if (carriesFiles(e)) { dragging++; $('home').classList.add('over'); } });
document.addEventListener('dragleave',e => {
  if (carriesFiles(e) && --dragging <= 0) { dragging = 0; $('home').classList.remove('over'); }
});
document.addEventListener('drop',e => {
  dragging = 0;
  $('home').classList.remove('over');
  if (carriesFiles(e)) addFiles(e.dataTransfer.files);
});

let findTimer, findRequest = 0;
async function findAll() {
  clearTimeout(findTimer);
  const q = $('find').value.trim(), request = ++findRequest;
  $('found').hidden = !q;
  $('jobs').hidden = !!q;
  $('hint').hidden = !!q || !$('jobs').childElementCount;
  if (q && picking && !bulk) pickMode(false);
  $('pick').disabled = !!q || !!bulk;
  if (!q) return;
  try {
    const groups = await api('/api/search?q=' + encodeURIComponent(q));
    if (request !== findRequest) return;
    $('found').replaceChildren(...(groups.length ? groups.map(g => {
      const box = node('section','found'), title = node('h3','',g.title);
      title.append(node('span','',g.total > g.hits.length ? `${g.total} matches, first ${g.hits.length} shown` : g.total === 1 ? '1 match' : g.total + ' matches'));
      box.append(title,...g.hits.map(h => {
        const line = button('',() => { wanted = q; location.hash = g.id + '@' + h.id; },'hit');
        const text = node('span');
        text.append(h.before,node('mark','',h.match),h.after);
        line.append(node('span','time',clock(h.start)),node('span','who',h.name),text);
        return line;
      }));
      if (!g.hits.length) box.append(button('Open recording',() => location.hash = g.id,'hit open'));
      return box;
    }) : [node('p','empty found','No recording mentions “' + q + '”')]));
  } catch (err) { fail(err); }
}
$('find').oninput = () => { clearTimeout(findTimer); findTimer = setTimeout(findAll,200); };

let wanted = '', exportNext = '';
const audio = $('audio'), scrollBox = $('scroll');
let created, data, path, people, segments, lines, active = -1, following = true, sampleEnd = null;
let saves = Promise.resolve(), generation = 0;
function showHome() {
  history.replaceState(null,'',location.pathname);
  navigate();
}
$('back').onclick = showHome;
window.onhashchange = navigate;
function quiet() {
  audio.onpause = null;
  audio.pause();
  playing(false);
  audio.onpause = paused;
  sampleEnd = null;
}
let arrived = false, shelfAt = 0;
async function navigate() {
  if (take) return;   // Leaving would cut off the recording on screen.
  const token = ++generation;
  const [id,spot] = location.hash.slice(1).split('@');
  const from = !arrived ? '' : !$('home').hidden ? 'home' : !$('reader').hidden ? 'reader' : '';
  clearTimeout(searchTimer);
  $('editor').close();
  if (!audio.paused) keepPlace();
  quiet();
  $('export').open = false;
  if (!id) {
    // Have the list ready first: drawing it during the movement would hold that up.
    const jobs = from === 'reader' && await Promise.race([api('').catch(() => null),new Promise(done => setTimeout(done,150))]);
    if (token !== generation) return;
    return turn(from === 'reader' && 'back',() => {
      arrived = true;
      quiet();
      audio.removeAttribute('src');
      audio.load();
      data = null;
      $('reader').hidden = true;
      $('home').hidden = false;
      if (jobs) showJobs(library = arrange(jobs));
      if (from !== 'home') $('shelf').scrollTop = shelfAt;
      document.title = 'Dialogue Recognition';
      tellShell();
      if ($('find').value.trim()) findAll();
      refresh();
    });
  }
  try {
    if (!/^\d{8}-\d{6}-[a-zA-Z0-9]{4}$/.test(id)) throw new Error('This recording address is not valid');
    const job = await api('/' + id);
    if (token !== generation) return;
    if (!job.result) throw new Error('This transcription is not finished yet');
    turn({home:'in',reader:'swap'}[from],() => openRecording(id,spot,job,token));
  } catch (err) {
    if (token === generation) { showHome(); fail(err); }
  }
}
function openRecording(id, spot, job, token) {
  arrived = true;
  quiet();
  if (!$('home').hidden) shelfAt = $('shelf').scrollTop;
  path = '/' + id;
  data = job.result;
  $('home').hidden = true;
  $('reader').hidden = false;
  setSidebar(!!localStorage.getItem('sidebar'));
  showSidebar();
  if (sidebarShown()) refresh();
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
  $('rate').value = '1';
  audio.src = '/api/jobs' + path + '/audio';
  audio.playbackRate = 1;
  const format = job.meta.filename.match(/\.([a-z0-9]{1,5})$/i)?.[1];
  $('export').querySelector('nav').replaceChildren(...[
    ['export?format=mp4','Recording with subtitles (MP4)','One file to keep. Plays in video players such as VLC, and reopens here without transcribing again.'],
    ['export?format=srt','Subtitles only (SRT)','Keep it next to the recording, with the same file name.'],
    ['source','Original recording' + (format ? ` (${format.toUpperCase()})` : '')],
    null,
    ['export?format=docx','Word'],['export?format=txt','Plain text'],['export?format=md','Markdown'],
    ['export?format=html','Web page (HTML)','Search and listen in a browser, without this app. Keep it next to the recording.']
  ].map(entry => {
    if (!entry) return node('hr');
    const [link,label,hint] = entry, a = node('a','',label);
    if (hint) {
      const info = node('span','info'), tip = node('small','',hint);
      tip.id = 'tip-' + link.split('=')[1];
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
      if (link.endsWith('mp4') && !await prepared(path,token)) return;
      if (token === generation) window.location.assign(a.href);
    };
    return a;
  }));
  draw();
  scrollBox.scrollTop = 0;
  follow(true);
  if (!document.activeElement.closest('#list')) scrollBox.focus({preventScroll:true});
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
$('rename').onclick = async () => {
  const title = prompt('Recording title',$('title').dataset.name)?.trim();
  if (!title) return;
  try {
    await save({title});
    nameIn($('title'),document.title = $('title').title = title);
    refresh();
  } catch (err) { fail(err); }
};
document.addEventListener('click',e => {
  if (!$('export').contains(e.target)) $('export').open = false;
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
  $('facts').textContent = [spoken(data.duration),people.size === 1 ? '1 speaker' : people.size + ' speakers',day(created)].join(' · ');
  drawText();
}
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
matchMedia('(prefers-color-scheme:dark)').addEventListener('change',() => { drawMap(); document.querySelectorAll('.thumb').forEach(paintThumb); });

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
      span.onclick = () => { if (getSelection().isCollapsed) jump(s.start); };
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
$('rate').onchange = () => { audio.playbackRate = Number($('rate').value); };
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
function focusSearch() {
  const box = $('reader').hidden ? $('find') : $('query');
  box.focus();
  box.select();
}
document.addEventListener('keydown',e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && !$('editor').open) {
    e.preventDefault();
    focusSearch();
  }
  if ($('reader').hidden || $('editor').open || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === 'Escape') $('export').open = false;
  if (e.target.matches('input:not([type=range]),textarea,select,[contenteditable]')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) toggle();
  } else if (['ArrowLeft','ArrowRight'].includes(e.key) && !e.target.matches('input')) {
    e.preventDefault();
    skip(e.key === 'ArrowLeft' ? -5 : 5);
  } else if (['PageUp','PageDown','Home','End','ArrowUp','ArrowDown'].includes(e.key)) follow(false);
});
