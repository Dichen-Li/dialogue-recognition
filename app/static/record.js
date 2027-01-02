'use strict';
// Recording: sound is sent to the server twice a second and written to disk at once.
let take = null;   // The recording on screen, or null.
const STEP = .03;  // Seconds per bar in the waveform.
const canvas = $('wave');

// In the app, the microphone, the waveform and the clock belong to the window itself (macapp/record.swift), so
// neither waits for this page. A browser does both here.
const native = window.webkit?.messageHandlers?.recorder;
const ask = (what,more) => native.postMessage({do:what,...more});
function place() {
  if (!native || !take) return;
  const {x,y,width,height} = canvas.getBoundingClientRect(), clock = $('elapsed').getBoundingClientRect();
  ask('place',{x,y,width,height:clock.bottom - y,split:height});
}
if (native) $('elapsed').style.opacity = 0;   // Still there for VoiceOver.
new ResizeObserver(place).observe(canvas);
window.addEventListener('resize',place);
function receive(text) {
  if (!take) return;
  const raw = atob(text), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  store(take,new Int16Array(bytes.buffer));
  showTime(take.samples / take.rate);
}
function microphoneLost() {
  if (!take) return;
  take.gone = true;
  pause(true);
  fail('The microphone was disconnected. Everything so far is saved. Connect one, then press Resume.');
}
async function openMicrophone(t) {
  // The untouched sound: call-style processing would cut distant voices in a room.
  const stream = await navigator.mediaDevices.getUserMedia(
    {audio:{channelCount:1,echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
  t.stream = stream;
  t.input = t.context.createMediaStreamSource(stream);
  t.input.connect(t.mic);
  const track = stream.getAudioTracks()[0];
  t.device = track.label;
  track.onended = () => {
    if (take === t && !t.ending) microphoneLost();
  };
}
async function startRecording() {
  if (take) return;
  if (!native && !navigator.mediaDevices?.getUserMedia) return fail('This browser cannot record. Use the Dialogue Recognition app.');
  const t = take = {levels:[],peak:0,filled:0,samples:0,shown:0,waiting:[],sent:0,lines:0,paused:false,ending:false,heardAt:0};
  $('record').disabled = true;
  $('record').classList.add('starting');
  pickMode(false);
  try {
    if (native) {
      try { ({rate:t.rate,device:t.device} = await ask('start')); }
      catch (err) { throw Object.assign(new Error(err.message || err),{name:/NotAllowed/.test(err) ? 'NotAllowedError' : /NotFound/.test(err) ? 'NotFoundError' : 'Error'}); }
    } else {
      t.context = new AudioContext({sampleRate:48000});
      await t.context.audioWorklet.addModule('/static/mic.js');
      t.mic = new AudioWorkletNode(t.context,'mic',{channelCount:1,channelCountMode:'explicit',outputChannelCount:[1]});
      // A node is only run while it leads to the output; it stays silent.
      t.mic.connect(t.context.destination);
      await openMicrophone(t);
      await t.context.resume();
      t.rate = t.context.sampleRate;
    }
    const meta = await api('/api/record','POST',{rate:t.rate,words:$('terms').value});
    t.path = '/' + meta.id;
    t.id = meta.id;
    t.title = meta.title;
  } catch (err) {
    release(t);
    take = null;
    return fail(err.name === 'NotAllowedError' ? 'Microphone access is off. Turn it on in System Settings › Privacy & Security › Microphone, then try again.' :
      err.name === 'NotFoundError' ? 'No microphone was found. Connect one and try again.' : err);
  } finally { $('record').disabled = false; $('record').classList.remove('starting'); }
  clearTimeout(timer);
  generation++;   // A change of screens that is still under way must not come back over this one.
  drag?.end();
  loading = false;
  if (!audio.paused) keepPlace();
  quiet();
  $('error').hidden = true;
  $('app').hidden = true;
  tellShell();
  $('recorder').hidden = false;
  $('takeTitle').textContent = document.title = t.title;
  $('takeInfo').textContent = t.device || '';
  $('draft').replaceChildren(node('p','quiet','Listening…'));
  showTime(0);
  if (native) place();
  else { t.mic.port.onmessage = e => hear(t,e.data); requestAnimationFrame(paint); }
  showState();
  send(t);
  listen(t);
}
function hear(t,block) {
  if (t.paused || t.ending) return;
  const sound = new Int16Array(block.length), size = Math.round(t.rate * STEP);
  for (let i = 0; i < block.length; i++) {
    const v = Math.max(-1,Math.min(1,block[i]));
    sound[i] = v * 32767;
    t.peak += v * v;
    if (++t.filled === size) {
      // Decibels, so that a quiet and a loud voice are both visible.
      t.levels.push(Math.max(0,Math.min(1,(10 * Math.log10(t.peak / size + 1e-10) + 55) / 49)));
      t.peak = t.filled = 0;
    }
  }
  store(t,sound);
}
function store(t,sound) {
  t.waiting.push(sound);
  t.samples += sound.length;
  t.heardAt = performance.now();
}
const wait = ms => new Promise(done => setTimeout(done,ms));

// One request at a time. A failed part stays in line and is sent again.
async function flush(t) {
  while (t.waiting.length) {
    const parts = t.waiting.slice(0,3000);
    const body = new Int16Array(parts.reduce((n,p) => n + p.length,0));
    let at = 0;
    for (const part of parts) { body.set(part,at); at += part.length; }
    const res = await fetch('/api/jobs' + t.path + '/take',{method:'POST',body,headers:{...headers,'X-Offset':String(t.sent)}});
    if (!res.ok) throw Object.assign(new Error((await res.json()).error),{status:res.status});
    t.sent += body.byteLength;
    t.waiting.splice(0,parts.length);
  }
}
async function send(t) {
  let misses = 0;
  while (take === t && !t.ending) {
    try {
      await flush(t);
      if (misses > 3) $('error').hidden = true;
      misses = 0;
    } catch (err) {
      if (t.ending) return;
      if (err.status === 409) { leave(t,t.id); return fail('The recording was ended elsewhere. What was recorded is in your library.'); }
      if (++misses === 4) fail(err.status === 507 ? err : 'Saving is delayed. Keep this window open; the sound is kept and saved as soon as possible.');
    }
    await wait(500);
  }
}
const cjk = /[\u2e80-\u9fff\uff00-\uffef]/;
async function listen(t) {
  let block = null, body, last = null;
  while (take === t && !t.ending) {
    try {
      const news = await api(t.path + '/live?from=' + t.lines);
      if (take !== t) return;
      const box = $('live'), low = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      if (news.lines.length || news.draft) $('draft').querySelector('.quiet')?.remove();
      for (const line of news.lines) {
        // Sentences that follow each other closely share a paragraph.
        if (!block || line.start - last.end > 2 || body.textContent.length > 260) {
          block = node('article','said');
          body = node('p');
          block.append(node('span','time',clock(line.start)),body);
          $('draft').append(block);
        } else if (!cjk.test(last.text.slice(-1)) || !cjk.test(line.text[0])) body.append(' ');
        body.append(line.text);
        last = line;
        t.lines++;
      }
      let tail = $('draft').querySelector('.tail');
      if (news.draft) {
        if (!tail) { tail = node('article','said tail'); tail.append(node('span'),node('p')); }
        // The end is still changing, so its full stop means nothing yet.
        tail.lastChild.textContent = news.draft.replace(/[.。]$/,'');
        $('draft').append(tail);
      } else tail?.remove();
      if (!news.live && !t.warned) {
        t.warned = true;
        $('draft').append(node('p','quiet','Live text is not available right now. Recording continues, and the transcript is made when you finish.'));
      }
      if (low) box.scrollTop = box.scrollHeight;
    } catch {}
    await wait(600);
  }
}

// MARK: Waveform

function paint() {
  const t = take;
  if (!t || $('recorder').hidden) return;
  // Sound arrives in parts; run on the screen's own clock and stay with it.
  const tick = performance.now(), passed = (tick - (t.tick || tick)) / 1000;
  const heard = t.samples / t.rate + (t.paused ? 0 : Math.min(.15,(tick - t.heardAt) / 1000));
  t.shown = t.paused || Math.abs(heard - t.shown) > .3 ? heard : t.shown + passed + (heard - t.shown - passed) * .1;
  t.tick = tick;
  drawWave(t,t.shown);
  showTime(t.shown);
  requestAnimationFrame(paint);
}
function showTime(now) {
  const whole = Math.floor(now), hours = Math.floor(whole / 3600), two = n => String(n).padStart(2,'0');
  $('elapsed').textContent = (hours ? hours + ':' : '') + two(Math.floor(whole / 60) % 60) + ':' + two(whole % 60) + '.' + two(Math.floor(now * 100) % 100);
}
function drawWave(t,now) {
  const ratio = devicePixelRatio, wide = canvas.clientWidth, high = canvas.clientHeight;
  if (canvas.width !== Math.round(wide * ratio) || canvas.height !== Math.round(high * ratio)) {
    canvas.width = Math.round(wide * ratio);
    canvas.height = Math.round(high * ratio);
  }
  const pen = canvas.getContext('2d'), style = getComputedStyle($('recorder'));
  const color = name => style.getPropertyValue(name).trim();
  pen.setTransform(ratio,0,0,ratio,0,0);
  pen.clearRect(0,0,wide,high);
  const gap = 2.5, middle = Math.round(wide / 2), ruler = high - 22, centre = ruler / 2, scale = gap / STEP;
  const x = seconds => middle + (seconds - now) * scale;
  // Time marks
  pen.font = '11px -apple-system,system-ui,sans-serif';
  pen.textAlign = 'center';
  for (let s = Math.max(0,Math.floor(now - middle / scale)); x(s) < wide + 30; s++) {
    pen.fillStyle = color('--line');
    pen.fillRect(x(s),ruler,1,s % 2 ? 4 : 7);
    pen.fillStyle = color('--faint');
    if (s % 2 === 0) pen.fillText(Math.floor(s / 60) + ':' + String(s % 60).padStart(2,'0'),x(s),high - 1);
  }
  // Bars
  const first = Math.max(0,Math.floor((now - middle / scale) / STEP));
  pen.fillStyle = color('--rec');
  pen.beginPath();
  for (let i = first; i < t.levels.length; i++) {
    const tall = Math.max(1,Math.pow(t.levels[i],1.7) * (ruler - 26));
    pen.roundRect(x(i * STEP),centre - tall / 2,1,tall,.5);
  }
  pen.fill();
  // What is still to come
  pen.fillStyle = color('--line');
  pen.beginPath();
  for (let i = t.levels.length + 1; x(i * STEP) < wide; i++) pen.roundRect(x(i * STEP),centre - .5,1,1,.5);
  pen.fill();
  // Playhead
  pen.fillStyle = color('--head');
  pen.fillRect(middle - .75,6,1.5,ruler - 12);
  pen.beginPath();
  pen.arc(middle,6,3.5,0,7);
  pen.arc(middle,ruler - 6,3.5,0,7);
  pen.fill();
}

// MARK: Buttons

function showState() {
  $('recorder').classList.toggle('paused',take.paused);
  $('pause').replaceChildren(icon(take.paused ? 'mic' : 'pause'),take.paused ? 'Resume' : 'Pause');
  $('takeState').textContent = take.paused ? 'Paused' : 'Recording';
}
async function pause(on) {
  const t = take;
  if (!t || t.ending) return;
  if (!on && native && t.gone) {
    try { await ask('again'); t.gone = false; }
    catch { return fail('No microphone was found. Connect one and try again.'); }
  }
  if (!on && !native && t.stream.getAudioTracks()[0].readyState === 'ended') {
    try { t.input.disconnect(); await openMicrophone(t); }
    catch { return fail('No microphone was found. Connect one and try again.'); }
  }
  if (!on) { $('error').hidden = true; await t.context?.resume(); }
  t.paused = on;
  t.heardAt = performance.now();
  if (native) await ask('pause',{on});
  showState();
}
function release(t) {
  if (native) ask('stop').catch(() => {});
  t.stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
  t.context?.close().catch(() => {});
}
/** Goes on with the new recording, or with the one that was open before. */
function leave(t, id) {
  t.ending = true;
  release(t);
  take = null;
  $('recorder').hidden = true;
  $('app').hidden = false;
  if (id) history.replaceState(null,'','#' + id);
  navigate();
}
async function finishRecording() {
  const t = take;
  if (!t || t.ending) return;
  $('finish').disabled = $('pause').disabled = $('discard').disabled = true;
  t.paused = true;
  t.ending = true;   // Ends the loops; the last part is sent here.
  try {
    if (native) await ask('pause',{on:true});
    await wait(50);
    let sent = false;
    for (let i = 0; !sent; i++) {
      try { await flush(t); sent = true; }
      catch (err) { if (i > 5) throw err; await wait(700); }
    }
    await api(t.path + '/stop','POST');
    leave(t,t.id);
    keep(t);
  } catch (err) {
    if (/Nothing was recorded|already ended/.test(err.message)) leave(t);
    else { t.ending = false; showState(); send(t); listen(t); }
    fail(err);
  } finally { $('finish').disabled = $('pause').disabled = $('discard').disabled = false; }
}
async function discardRecording() {
  const t = take, before = t?.paused;
  if (!t || t.ending) return;
  await pause(true);
  if (!await question({title:'Discard this recording?',detail:'It is moved to the Trash.',action:'Discard',danger:true})) return before || pause(false);
  t.ending = true;   // Ends the loops, so that nothing more is sent to it.
  try { await api(t.path + '/discard','POST'); leave(t); }
  catch (err) { t.ending = false; send(t); listen(t); fail(err); }
}
$('record').onclick = startRecording;
$('pause').onclick = () => pause(!take.paused);
$('finish').onclick = finishRecording;
$('discard').onclick = discardRecording;
window.addEventListener('beforeunload',e => { if (take) e.preventDefault(); });
document.addEventListener('keydown',e => {
  if (!take || $('recorder').hidden || e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.code !== 'Space') return;
  if (e.target.matches('button')) return;
  e.preventDefault();
  pause(!take.paused);
});

// MARK: After recording: a name and a format, while the transcript is completed

function offerFormats(box, source) {
  const chosen = localStorage.getItem('format') || 'mp4';
  box.replaceChildren(...FORMATS.map(format => {
    const label = node('label','format'), radio = node('input');
    radio.type = 'radio';
    radio.name = box.id;
    radio.value = format[0];
    radio.checked = format[0] === chosen;
    label.title = format[2] || '';
    label.append(radio,...kind(format,source));
    return label;
  }));
}
let keeping = null;
function keep(t) {
  keeping = {path:t.path,id:t.id,title:t.title,done:false,saving:false};
  $('keepName').value = t.title;
  offerFormats($('formats'),'m4a');
  $('keepVoices').value = '';
  $('keepSave').disabled = false;
  $('keepSave').textContent = 'Save…';
  $('keepBar').value = 0;
  $('keep').showModal();
  $('keepName').select();
  watch(keeping);
}
async function watch(k) {
  const turn = k.turn = (k.turn || 0) + 1, current = () => keeping === k && k.turn === turn;
  while (current()) {
    try {
      const p = (await api(k.path)).progress;
      if (!current()) return;
      const over = ['error','canceled','interrupted'].includes(p.state);
      $('keepBar').value = p.percent || 0;
      $('keepState').textContent = p.state === 'done' ? 'The transcript is ready.' : over ? p.error || labels[p.state] :
        p.state === 'queued' ? 'Waiting for another recording to finish…' :
        'Completing the transcript and telling speakers apart' + (p.eta_seconds > 1 ? ', ' + spoken(p.eta_seconds) + ' left' : '…');
      if (over) { $('keepSave').disabled = true; return; }
      if (p.state === 'done') {
        k.done = true;
        if (k.saving) finishSaving(k);
        return;
      }
    } catch {}
    await wait(700);
  }
}
async function rename(k) {
  const title = $('keepName').value.trim();
  if (title && title !== k.title) { await api(k.path + '/edits','PUT',{title}); k.title = title; }
}
async function finishSaving(k) {
  try { await rename(k); }
  catch (err) { fail(err); }
  if (keeping !== k) return;
  keeping = null;
  const format = $('formats').querySelector(':checked').value;
  localStorage.setItem('format',format);
  $('keep').close();
  // The transcript opens and saves the file the same way its Export menu does.
  exportNext = linkFor(format);
  open(k.id);
}
/** The transcript is being made already; it starts over with the number of people. */
$('keepVoices').onchange = async () => {
  const k = keeping;
  if (!k) return;
  k.turn++;   // What it is told until then is about the transcript that is given up.
  k.done = false;
  try { await api(k.path + '/voices','POST',{voices:Number($('keepVoices').value) || null}); }
  catch (err) { fail(err); }
  if (keeping === k) watch(k);
};
$('keepForm').onsubmit = e => {
  e.preventDefault();
  if (!keeping) return;
  if (keeping.done) return finishSaving(keeping);
  keeping.saving = true;
  $('keepSave').disabled = true;
  $('keepSave').textContent = 'Saves when ready';
};
$('keepLater').onclick = () => $('keep').close();
$('keep').onclose = async () => {
  const k = keeping;
  keeping = null;
  if (!k) return;
  try { await rename(k); } catch (err) { fail(err); }
  refresh();
};

navigate();
