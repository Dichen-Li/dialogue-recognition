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

// Where each recording was left, so hours of audio need not be found again.
function remembered(id) { return Number(localStorage.getItem('at-' + id)) || 0; }

let timer, listRequest = 0, listed = '';
const labels = {queued:'Waiting', running:'Transcribing', done:'Done', canceled:'Canceled',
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
function row(title, subtitle, open) {
  const el = node('article','job'), info = node('div','job-info');
  info.append(open ? button(title,open,'name') : node('strong','name',title),node('p','',subtitle));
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
  const el = row(job.title,detail,done && (() => location.hash = job.id));
  if (p.error) el.querySelector('p').className = 'problem';
  el.dataset.job = job.id;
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
  if (busy) actions.append(action('close','Cancel','/cancel'));
  else {
    if (!done) actions.append(action('retry','Resume','/resume'));
    actions.append(action('trash','Move to Trash','','DELETE'));
  }
  el.append(actions);
  return el;
}
async function refresh() {
  clearTimeout(timer);
  if ($('home').hidden) return;
  const request = ++listRequest;
  try {
    const jobs = await api('');
    if (request !== listRequest || $('home').hidden) return;
    // Keep looking even when nothing is running: the command line adds recordings too.
    timer = setTimeout(refresh,jobs.some(job => ['queued','running'].includes(job.progress.state)) ? 1500 : 4000);
    const state = JSON.stringify(jobs);
    if (state === listed && $('jobs').children.length === jobs.length) return;
    listed = state;
    $('total').textContent = jobs.length || '';
    $('drop').hidden = jobs.length > 0;
    $('hint').hidden = !jobs.length;
    const focused = document.activeElement;
    const rowId = focused.closest('[data-job]')?.dataset.job;
    $('jobs').replaceChildren(...jobs.map(jobRow));
    if (rowId) {
      const previous = Array.from($('jobs').children).find(el => el.dataset.job === rowId);
      const buttons = Array.from(previous?.querySelectorAll('button') || []);
      (buttons.find(b => b.title === focused.title) || buttons[0])?.focus({preventScroll:true});
    }
  } catch (err) { fail('Could not load the recordings. Reload the page, or reopen the app.'); }
}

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

let wanted = '';
const audio = $('audio'), scrollBox = $('scroll');
let created, data, path, people, segments, lines, active = -1, following = true, sampleEnd = null;
let saves = Promise.resolve(), generation = 0;
function showHome() {
  history.replaceState(null,'',location.pathname);
  navigate();
}
$('back').onclick = showHome;
window.onhashchange = navigate;
async function navigate() {
  const token = ++generation;
  const [id,spot] = location.hash.slice(1).split('@');
  clearTimeout(timer);
  clearTimeout(searchTimer);
  $('editor').close();
  if (!audio.paused) keepPlace();
  audio.onpause = null;
  audio.pause();
  playing(false);
  audio.onpause = paused;
  audio.removeAttribute('src');
  audio.load();
  sampleEnd = null;
  $('export').open = false;
  $('reader').hidden = true;
  $('home').hidden = !!id;
  if (!id) {
    document.title = 'Dialogue Recognition';
    data = null;
    if ($('find').value.trim()) findAll();
    return refresh();
  }
  try {
    if (!/^\d{8}-\d{6}-[a-zA-Z0-9]{4}$/.test(id)) throw new Error('This recording address is not valid');
    path = '/' + id;
    const job = await api(path);
    if (token !== generation) return;
    if (!job.result) throw new Error('This transcription is not finished yet');
    data = job.result;
    $('reader').hidden = false;
    document.title = $('title').textContent = job.meta.title;
    $('title').title = job.meta.title;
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
    scrollBox.focus({preventScroll:true});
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
  } catch (err) {
    if (token === generation) { showHome(); fail(err); }
  }
}
$('rename').onclick = async () => {
  const title = prompt('Recording title',$('title').textContent)?.trim();
  if (!title) return;
  try {
    await save({title});
    document.title = $('title').textContent = $('title').title = title;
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
  const map = $('map'), wide = Math.round(map.clientWidth * devicePixelRatio);
  if (!data || !wide) return;
  map.width = wide;
  const pen = map.getContext('2d'), colors = new Map();
  for (const person of people.values()) for (const id of person.ids)
    colors.set(id,only === null || only === person.name ? getComputedStyle(document.documentElement).getPropertyValue('--' + 'abcdef'[person.tone.slice(4)]) : 'transparent');
  for (const s of data.segments) {
    pen.fillStyle = colors.get(s.speaker);
    pen.fillRect(s.start / data.duration * wide,0,Math.max(1,(s.end - s.start) / data.duration * wide),map.height);
  }
}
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
  $('seek').style.setProperty('--done',100 * t / data.duration + '%');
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
navigate();
