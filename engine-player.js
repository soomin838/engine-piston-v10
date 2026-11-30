import {Engine, MAX_CYLINDERS, MAX_RPM, SAMPLE_RATE, dampRecordedTails, engineLayout, firingIntervals, loadAudioBytes, stereoPlanes} from './engine-audio.js';
import {loadRevforge} from './revforge/index.js';

const byId = id => document.getElementById(id);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const percent = id => Number(byId(id).value) / 100;
const controls = () => ({rpm: Number(byId('rate').value), load: percent('load')});
const settings = () => ({
  cylinder: percent('cylinder'), exhaust: percent('exhaust'), body: percent('body'),
  intake: percent('intake'), variation: percent('variation'),
  exhaustHz: Number(byId('exhaustHz').value), bodyHz: Number(byId('bodyHz').value),
  afterfire: byId('afterfire').checked, limiter: byId('limiter').checked,
  limitRpm: Number(byId('limitRpm').value),
});
const sourceStatus = byId('source-status');
const liveStatus = byId('live-status');
const renderStatus = byId('render-status');
const suggestionStatus = byId('suggestion-status');
const player = byId('preview');
const durationInput = byId('duration');
let samples = [];
let layout;
let context;
let liveReady;
let monitor;
let workletReady = false;
let live = false;
let starting = false;
let loading = false;
let recording = false;
let finishing = false;
let rendering = false;
let capture = [];
let previewURL;
let liveURL;
let previewKey;
let timelineURL;

function trackNames() {
  return [
    ...Array.from({length: layout.order.length}, (_, index) => 'Cylinder_' + String(index + 1).padStart(2, '0') + '.wav'),
    'Exhaust.wav', 'Chassis.wav', 'Intake.wav', 'Engine_Mix.wav',
  ];
}

function duration() {
  return Math.round(clamp(durationInput.value === '' ? 6 : Number(durationInput.value), .1, 60) * 100) / 100;
}

function refreshButtons() {
  const locked = loading || recording || finishing || starting || rendering;
  const noSources = samples.length === 0;
  byId('reset-settings').disabled = locked;
  byId('demo-curve').disabled = rendering;
  byId('play').disabled = noSources || live || starting || loading || rendering;
  byId('stop').disabled = !live || finishing;
  byId('record').disabled = noSources || finishing || starting || loading || (rendering && !recording);
  byId('record').textContent = recording ? '■ 녹음 종료' : '● 실시간 녹음';
  for (const id of ['preview-curve', 'render-wav', 'render-stems']) byId(id).disabled = noSources || rendering || loading;
  byId('example').disabled = rendering;
  if (recording || finishing || starting) byId('preview-curve').disabled = true;
}

function resetMonitor() {
  stopLive();
  monitor?.disconnect();
  monitor?.port.close();
  monitor = null;
}

function updateLayout() {
  layout = engineLayout('f1V10', samples.length);
  byId('firing-order').textContent = layout.order.join(' → ');
  const intervals = firingIntervals(layout);
  const angles = intervals.every(angle => angle === intervals[0]) ? [intervals[0]] : intervals;
  const firing = '점화 간격 ' + angles.map(angle => Number(angle.toFixed(2)) + '°').join(' · ');
  byId('engine-reference').textContent = layout.reference ? firing + ' / ' + layout.reference : firing;
  const count = layout.order.length;
  const inputCount = samples.length;
  byId('engine-note').textContent = count > inputCount ? inputCount + '개 소리를 ' + count + '기통에 반복 배정' :
    count < inputCount ? count + '기통에서 ' + inputCount + '개 소리를 번갈아 사용' : '';
  clearTimelinePreview();
}

function playbackSamples() {
  return dampRecordedTails(samples, layout.order.length);
}

async function loadDemo() {
  loading = true;
  refreshButtons();
  try {
    const response = await fetch('./default-exhaust.wav');
    if (!response.ok) throw new Error('기본 배기음 파일을 찾을 수 없습니다.');
    const decode = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    const buffer = await decode.decodeAudioData(await response.arrayBuffer());
    const frames = SAMPLE_RATE * .02;
    if (buffer.numberOfChannels !== 2 || buffer.length !== MAX_CYLINDERS * frames) {
      throw new Error('기본 배기음 파일의 형식이 맞지 않습니다.');
    }
    const channels = [buffer.getChannelData(0), buffer.getChannelData(1)];
    samples = Array.from({length: MAX_CYLINDERS}, (_, i) =>
      channels.map(channel => channel.slice(i * frames, (i + 1) * frames)));
    sourceStatus.textContent = '';
    updateLayout();
  } catch (error) {
    sourceStatus.textContent = '기본 배기음을 불러오지 못했습니다. 페이지를 새로고침해 주세요.';
    console.error(error);
  } finally {
    loading = false;
    refreshButtons();
  }
}

function updateControls() {
  for (const range of document.querySelectorAll('input[type=range]')) {
    byId(range.id + '-value').textContent = Number(range.value).toLocaleString('en-US') + (range.dataset.unit || '');
  }
  const limiter = byId('limiter').checked;
  byId('limitRpm').disabled = !limiter;
  const {rpm: requestedRpm} = controls();
  const rpm = limiter ? Math.min(requestedRpm, Number(byId('limitRpm').value)) : requestedRpm;
  const ratio = rpm / MAX_RPM;
  byId('rpm').textContent = rpm.toLocaleString('en-US');
  byId('needle').setAttribute('transform', 'rotate(' + (-90 + ratio * 180) + ' 120 120)');
  byId('arc').style.strokeDashoffset = 267 * (1 - ratio);
  sendControls();
}

function sendControls() {
  monitor?.port.postMessage({type: 'controls', controls: controls(), settings: settings()});
}

for (const control of document.querySelectorAll('input[type=range], #engine-settings input[type=checkbox]')) {
  control.addEventListener('input', updateControls);
}

byId('reset-settings').onclick = () => {
  for (const range of byId('engine-settings').querySelectorAll('input[type=range]')) {
    range.value = range.defaultValue;
  }
  for (const checkbox of byId('engine-settings').querySelectorAll('input[type=checkbox]')) {
    checkbox.checked = checkbox.defaultChecked;
  }
  updateControls();
  clearTimelinePreview();
};

async function beginLive() {
  player.pause();
  if (!context) context = new AudioContext({sampleRate: SAMPLE_RATE});
  await context.resume();
  if (!monitor) {
    if (!workletReady) {
      await context.audioWorklet.addModule('./engine-worklet.js');
      workletReady = true;
    }
    const wasm = await loadAudioBytes();
    monitor = new AudioWorkletNode(context, 'engine-monitor', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: {wasm, samples: playbackSamples(), settings: settings(), layout},
    });
    monitor.port.onmessage = ({data}) => {
      if (data.type === 'chunk') capture.push(data);
      if (data.type === 'finished') finishLiveRecording(data.limit);
      if (data.type === 'error') liveReady?.reject(new Error(data.message));
      if (data.type === 'playing') {
        liveStatus.dataset.audioEngine = 'Revforge ' + data.version;
        liveReady?.resolve();
      }
    };
    monitor.onprocessorerror = () => {
      monitor?.disconnect();
      monitor = null;
      live = false;
      liveReady?.reject(new Error('오디오 처리 오류'));
      if (recording || finishing) finishLiveRecording(false);
      liveStatus.textContent = '오디오 처리 오류가 났어. 재생 버튼으로 다시 시작해줘.';
      refreshButtons();
    };
    monitor.connect(context.destination);
  }
  if (!live) {
    delete liveStatus.dataset.audioEngine;
    const confirmed = new Promise((resolve, reject) => { liveReady = {resolve, reject}; });
    const timeout = setTimeout(() => liveReady?.reject(new Error('오디오 엔진 응답 시간 초과')), 5000);
    try {
      sendControls();
      monitor.port.postMessage({type: 'play', seed: Math.floor(Math.random() * 4294967296)});
      await confirmed;
      live = true;
    } catch (error) {
      resetMonitor();
      throw error;
    } finally {
      clearTimeout(timeout);
      liveReady = undefined;
    }
  }
  liveStatus.textContent = '실시간 재생 중';
}

async function startLive(shouldRecord) {
  if (starting) return;
  starting = true;
  refreshButtons();
  try {
    await beginLive();
    if (shouldRecord) {
      capture = [];
      recording = true;
      monitor.port.postMessage({type: 'record'});
      liveStatus.textContent = '녹음 중 · 최대 60초';
    }
  } catch (error) {
    liveStatus.textContent = '오디오를 시작할 수 없어. ' + error.message;
  } finally {
    starting = false;
    refreshButtons();
  }
}

function requestFinish() {
  if (!recording || finishing) return;
  finishing = true;
  monitor.port.postMessage({type: 'finish'});
  liveStatus.textContent = 'STEM을 만드는 중…';
  refreshButtons();
}

function stopLive() {
  requestFinish();
  monitor?.port.postMessage({type: 'stop'});
  live = false;
  if (!finishing) liveStatus.textContent = '';
  refreshButtons();
}

byId('play').onclick = () => startLive(false);
byId('stop').onclick = stopLive;
byId('record').onclick = () => recording ? requestFinish() : startLive(true);

const GRAPH_POINTS = 601;
const graphInsets = {left: 49, top: 12, right: 15, bottom: 24};

function curveFrom(knots) {
  const values = new Float32Array(GRAPH_POINTS);
  let segment = 0;
  for (let i = 0; i < values.length; i++) {
    const t = i / (values.length - 1);
    while (t > knots[segment + 1][0]) segment++;
    const [a, x] = knots[segment];
    const [b, y] = knots[segment + 1];
    values[i] = x + (y - x) * (t - a) / (b - a);
  }
  return values;
}

function valueAt(values, t) {
  const position = clamp(t, 0, 1) * (values.length - 1);
  const i = Math.floor(position);
  const next = Math.min(i + 1, values.length - 1);
  return values[i] + (values[next] - values[i]) * (position - i);
}

class Graph {
  constructor(canvas, max, color) {
    this.canvas = canvas;
    this.max = max;
    this.color = color;
    this.cursor = 0;
    this.values = new Float32Array(GRAPH_POINTS);
    this.painter = new ResizeObserver(() => this.draw());
    this.painter.observe(canvas);
    let previous;
    const point = event => {
      const {left, top, width, height} = canvas.getBoundingClientRect();
      return [
        Math.round(clamp((event.clientX - left - graphInsets.left) / (width - graphInsets.left - graphInsets.right), 0, 1) * (GRAPH_POINTS - 1)),
        1 - clamp((event.clientY - top - graphInsets.top) / (height - graphInsets.top - graphInsets.bottom), 0, 1),
      ];
    };
    const paint = event => {
      const [i, value] = point(event);
      if (previous && previous[0] !== i) {
        const [start, from] = previous;
        for (let j = Math.min(start, i); j <= Math.max(start, i); j++) {
          this.values[j] = from + (value - from) * (j - start) / (i - start);
        }
      } else this.values[i] = value;
      previous = [i, value];
      this.cursor = i;
      this.draw();
    };
    canvas.onpointerdown = event => {
      if (event.button !== 0) return;
      canvas.setPointerCapture(event.pointerId);
      canvas.focus({preventScroll: true});
      previous = null;
      paint(event);
    };
    canvas.onpointermove = event => { if (canvas.hasPointerCapture(event.pointerId)) paint(event); };
    canvas.onlostpointercapture = () => { previous = null; };
    canvas.onkeydown = event => {
      const step = event.shiftKey ? 1 : 10;
      switch (event.key) {
        case 'ArrowLeft': this.cursor = Math.max(0, this.cursor - step); break;
        case 'ArrowRight': this.cursor = Math.min(GRAPH_POINTS - 1, this.cursor + step); break;
        case 'ArrowUp':
        case 'ArrowDown': {
          const change = (event.key === 'ArrowUp' ? 1 : -1) * (event.shiftKey ? .01 : .05);
          const next = clamp(this.values[this.cursor] + change, 0, 1);
          for (let i = Math.max(0, this.cursor - step); i <= Math.min(GRAPH_POINTS - 1, this.cursor + step); i++) {
            this.values[i] = next;
          }
          break;
        }
        default: return;
      }
      event.preventDefault();
      this.draw();
    };
    canvas.onfocus = canvas.onblur = () => this.draw();
  }

  draw() {
    const canvas = this.canvas;
    const {width, height} = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const {left, top, right, bottom} = graphInsets;
    const w = width - left - right;
    const h = height - top - bottom;
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillStyle = '#9baab9';
    ctx.strokeStyle = '#2d3946';
    for (let i = 0; i <= 4; i++) {
      const x = left + w * i / 4;
      const y = top + h * i / 4;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, top + h);
      ctx.moveTo(left, y);
      ctx.lineTo(left + w, y);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillText(String(this.max * (1 - i / 4)), left - 8, y + 4);
      ctx.textAlign = i === 4 ? 'right' : 'center';
      ctx.fillText(Number((duration() * i / 4).toFixed(2)) + 's', x, height - 6);
    }
    ctx.beginPath();
    for (let i = 0; i < GRAPH_POINTS; i++) {
      const x = left + w * i / (GRAPH_POINTS - 1);
      const y = top + h * (1 - this.values[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = this.color;
    ctx.lineWidth = 2;
    ctx.stroke();
    if (!player.paused && Number.isFinite(player.duration)) {
      const x = left + w * clamp(player.currentTime / duration(), 0, 1);
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, top + h);
      ctx.strokeStyle = '#eef5ff';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    if (document.activeElement === canvas) {
      const x = left + w * this.cursor / (GRAPH_POINTS - 1);
      const y = top + h * (1 - this.values[this.cursor]);
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, 2 * Math.PI);
      ctx.fillStyle = '#eef5ff';
      ctx.fill();
    }
  }
}

const rpmGraph = new Graph(byId('rpm-graph'), MAX_RPM, '#6be6a9');
const loadGraph = new Graph(byId('load-graph'), 100, '#f8ad67');

function drawGraphs() {
  rpmGraph.draw();
  loadGraph.draw();
}

function defaultCurves() {
  const seconds = 14;
  const rpmKnots = [
    [0, 3100], [.4, 3400], [2.25, 9600], [2.45, 7400], [3.2, 5900], [4.25, 5300],
    [4.8, 6500], [6.2, 10300], [6.42, 8100], [7.02, 7300], [7.2, 7850],
    [7.55, 6800], [8.6, 5700], [9, 6100], [10.65, 11000], [10.84, 8100],
    [11.65, 6900], [12.7, 5100], [14, 2300],
  ];
  const loadKnots = [
    [0, 42], [.45, 67], [2.2, 95], [2.31, 3], [4.14, 3], [4.25, 76],
    [6.18, 94], [6.28, 2], [7.06, 2], [7.14, 55], [7.22, 60], [7.31, 2],
    [8.41, 2], [8.63, 72], [10.63, 95], [10.76, 2], [12.8, 2], [14, 2],
  ];
  durationInput.value = seconds;
  rpmGraph.values = curveFrom(rpmKnots.map(([time, rpm]) => [time / seconds, rpm / MAX_RPM]));
  loadGraph.values = curveFrom(loadKnots.map(([time, load]) => [time / seconds, load / 100]));
  byId('afterfire').checked = true;
  updateControls();
  clearTimelinePreview();
  suggestionStatus.textContent = '';
  drawGraphs();
}

byId('demo-curve').onclick = defaultCurves;

function racingCurve(seconds) {
  const knots = [];
  const between = (min, max) => min + (max - min) * Math.random();
  const shift = Math.max(.05, seconds / 550);
  const launch = seconds >= 2 && Math.random() < .25;
  const corners = Math.floor(between(Math.floor(seconds / 10), Math.floor(seconds / 3) + 1));
  const throttle = () => between(.91, 1);
  const maxGear = 8;
  let gear = launch ? 1 : Math.floor(between(2, 7));
  let time = 0;
  let rpm = launch ? between(8500, 10300) : between(6500, 11200);
  let upshifts = 0;
  let downshifts = 0;
  const add = (at, nextRpm, load) => {
    time = at;
    rpm = clamp(nextRpm, 0, MAX_RPM);
    knots.push([time / seconds, rpm / MAX_RPM, load]);
  };

  function accelerate(end) {
    while (true) {
      const peak = Math.min(11950, Math.max(rpm + 240, between(10950, 11925)));
      const climb = between(2400, 5100) * (1 - .08 * (gear - 1));
      const at = time + Math.max(shift, (peak - rpm) / climb);
      if (gear === maxGear || at + 2 * shift >= end) {
        if (at < end) add(at, peak, throttle());
        add(end, Math.min(peak, rpm + climb * (end - time)), throttle());
        return;
      }
      add(at, peak, throttle());
      const drop = between(.18, .28) - .015 * (gear - 1);
      add(at + shift, peak * (1 - drop), between(.18, .48));
      add(at + 2 * shift, rpm + climb * shift, throttle());
      gear++;
      upshifts++;
    }
  }

  function corner(end) {
    const start = time;
    const approachRpm = rpm;
    const severity = Math.random();
    const apex = start + (end - start) * between(.48, .76);
    const apexRpm = Math.max(4800, approachRpm - between(650, 1450) - severity * between(1100, 3200));
    const count = Math.min(gear - 1, Math.floor((apex - start) / .24), Math.floor(4 * severity));
    const interval = (apex - start) / (count + 1);
    const blipWidth = Math.min(shift, interval * .25);
    add(start + blipWidth, approachRpm - between(120, 420), between(.025, .17));
    for (let i = 1; i <= count; i++) {
      const offset = interval * (i + between(-.16, .16));
      const at = start + offset;
      const before = approachRpm + (apexRpm - approachRpm) * offset / (apex - start);
      add(at - blipWidth, before - between(300, 700), between(.02, .09));
      add(at, Math.min(11950, before + between(550, 1500)), between(.25, .54));
      add(at + blipWidth, before + between(220, 550), between(.02, .1));
    }
    gear -= count;
    downshifts += count;
    add(apex, apexRpm, .09 + (1 - severity) * between(.24, .5));
    add(end, Math.min(11000, apexRpm + (end - apex) * between(1300, 2800)), throttle());
  }

  add(0, rpm, launch ? between(.38, .64) : throttle());
  if (launch) {
    const release = Math.min(seconds * .28, between(.25, 1.05));
    add(release, rpm + between(-400, 450), between(.42, .69));
    add(release + 2 * shift, rpm * between(.76, .91), throttle());
  }

  const weights = Array.from({length: corners + 1}, () => between(.45, 1.75));
  const unit = (seconds - time) / weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 0; i < corners; i++) {
    const span = weights[i] * unit;
    const end = time + span;
    accelerate(time + span * between(.34, .77));
    corner(end);
  }
  accelerate(seconds);
  return {knots, launch, corners, upshifts, downshifts};
}

function clearTimelinePreview() {
  player.pause();
  player.removeAttribute('src');
  player.hidden = true;
  if (previewURL) URL.revokeObjectURL(previewURL);
  if (timelineURL) URL.revokeObjectURL(timelineURL);
  previewURL = previewKey = timelineURL = undefined;
  byId('timeline-download').hidden = true;
  renderStatus.textContent = '';
}

byId('example').onclick = () => {
  const {knots, launch, corners, upshifts, downshifts} = racingCurve(duration());
  rpmGraph.values = curveFrom(knots.map(([time, rpm]) => [time, rpm]));
  loadGraph.values = curveFrom(knots.map(([time, , load]) => [time, load]));
  clearTimelinePreview();
  const route = corners ? '코너 ' + corners + '개' : '직선';
  suggestionStatus.textContent = 'F1 추천 · ' + (launch ? '스타트 · ' : '') + route +
    ' · 업시프트 ' + upshifts + '회 · 다운시프트 ' + downshifts + '회';
  drawGraphs();
};
byId('flat').onclick = () => {
  rpmGraph.values.fill(controls().rpm / MAX_RPM);
  loadGraph.values.fill(controls().load);
  suggestionStatus.textContent = '';
  drawGraphs();
};
durationInput.oninput = drawGraphs;
durationInput.onchange = () => { durationInput.value = duration(); drawGraphs(); };
for (const event of ['timeupdate', 'play', 'pause', 'ended']) player.addEventListener(event, drawGraphs);

class Wav {
  constructor(frames) {
    this.buffer = new ArrayBuffer(44 + frames * 6);
    const view = new DataView(this.buffer);
    const tag = (offset, text) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    tag(0, 'RIFF');
    view.setUint32(4, this.buffer.byteLength - 8, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, SAMPLE_RATE, true);
    view.setUint32(28, SAMPLE_RATE * 6, true);
    view.setUint16(32, 6, true);
    view.setUint16(34, 24, true);
    tag(36, 'data');
    view.setUint32(40, frames * 6, true);
    this.bytes = new Uint8Array(this.buffer);
    this.offset = 44;
  }

  write([left, right], frames, tailFrames = Infinity) {
    let offset = this.offset;
    for (let i = 0; i < frames; i++) {
      const fade = Math.min(1, (tailFrames - i - 1) / 384);
      const l = Math.round(clamp(left[i] * fade, -1, 1) * 8388607);
      const r = Math.round(clamp(right[i] * fade, -1, 1) * 8388607);
      this.bytes[offset++] = l;
      this.bytes[offset++] = l >> 8;
      this.bytes[offset++] = l >> 16;
      this.bytes[offset++] = r;
      this.bytes[offset++] = r >> 8;
      this.bytes[offset++] = r >> 16;
    }
    this.offset = offset;
  }

  blob() {
    return new Blob([this.buffer], {type: 'audio/wav'});
  }
}

const crcTable = Uint32Array.from({length: 256}, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function makeZip(names, wavs) {
  const encoder = new TextEncoder();
  const files = [];
  const directory = [];
  let offset = 0;
  for (let i = 0; i < names.length; i++) {
    const name = encoder.encode(names[i]);
    const bytes = wavs[i].bytes;
    let crc = 0xffffffff;
    for (let j = 0; j < bytes.length; j++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[j]) & 255];
    crc ^= 0xffffffff;
    const local = new Uint8Array(30 + name.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(12, 33, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, bytes.length, true);
    l.setUint32(22, bytes.length, true);
    l.setUint16(26, name.length, true);
    local.set(name, 30);
    files.push(local, bytes);
    const item = new Uint8Array(46 + name.length);
    const d = new DataView(item.buffer);
    d.setUint32(0, 0x02014b50, true);
    d.setUint16(4, 20, true);
    item.set(local.subarray(4, 30), 6);
    d.setUint32(42, offset, true);
    item.set(name, 46);
    directory.push(item);
    offset += local.length + bytes.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, names.length, true);
  end.setUint16(10, names.length, true);
  end.setUint32(12, directory.reduce((sum, item) => sum + item.length, 0), true);
  end.setUint32(16, offset, true);
  return new Blob([...files, ...directory, end.buffer], {type: 'application/zip'});
}

function showDownload(link, blob, name, previousURL, auto) {
  if (previousURL) URL.revokeObjectURL(previousURL);
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = name;
  link.hidden = false;
  if (auto) link.click();
  return url;
}

function finishLiveRecording(limit) {
  recording = false;
  finishing = false;
  try {
    const frames = capture.reduce((total, chunk) => total + chunk.frames, 0);
    if (!frames) {
      liveStatus.textContent = '녹음된 오디오가 없어.';
      return;
    }
    const names = trackNames();
    const wavs = names.map(() => new Wav(frames));
    let remaining = frames;
    for (const chunk of capture) {
      wavs.forEach((wav, i) => wav.write(chunk.tracks[i], chunk.frames, remaining));
      remaining -= chunk.frames;
    }
    liveURL = showDownload(byId('live-download'), makeZip(names, wavs), 'Engine_Live_STEMS.zip', liveURL, true);
    liveStatus.textContent = (limit ? '60초 녹음 제한에 도달했어. ' : '') + '실시간 STEM ZIP 준비 완료';
  } catch (error) {
    liveStatus.textContent = '녹음 WAV를 만들 수 없어. ' + error.message;
  } finally {
    capture = [];
    refreshButtons();
  }
}

async function renderTimeline(mode) {
  if (rendering || (mode === 'preview' && (recording || finishing || starting))) return;
  const frames = Math.round(duration() * SAMPLE_RATE);
  const rpm = rpmGraph.values.slice();
  const load = loadGraph.values.slice();
  const config = settings();
  const names = trackNames();
  const key = JSON.stringify([frames, config, layout, [...rpm], [...load]]);
  const includeStems = mode === 'stems';
  rendering = true;
  refreshButtons();
  renderStatus.textContent = '그래프를 렌더링하는 중…';
  let engine;
  try {
    let blob;
    if (key === previewKey && !includeStems) {
      if (mode === 'preview') {
        stopLive();
        player.currentTime = 0;
        await player.play().catch(() => {});
      } else {
        timelineURL = showDownload(byId('timeline-download'), await (await fetch(previewURL)).blob(),
          'Engine_Mix.wav', timelineURL, true);
      }
    } else {
      const revforge = await loadRevforge(await loadAudioBytes());
      engine = new Engine(revforge, playbackSamples(), config, 18330211, layout);
      const wavs = (includeStems ? names : ['Engine_Mix.wav']).map(() => new Wav(frames));
      const stems = includeStems ? stereoPlanes(engine.trackCount, 128) : null;
      const mix = stereoPlanes(1, 128)[0];
      let updateAt = performance.now();
      for (let start = 0; start < frames; start += 128) {
        const n = Math.min(128, frames - start);
        const a = start / frames;
        const b = (start + n) / frames;
        engine.process(stems, mix, n, MAX_RPM * valueAt(rpm, a), MAX_RPM * valueAt(rpm, b),
          valueAt(load, a), valueAt(load, b));
        if (stems) stems.forEach((track, i) => wavs[i].write(track, n, frames - start));
        wavs.at(-1).write(mix, n, frames - start);
        if (performance.now() - updateAt > 40) {
          renderStatus.textContent = '렌더링 중 · ' + Math.round(start / frames * 100) + '%';
          await new Promise(resolve => setTimeout(resolve, 0));
          updateAt = performance.now();
        }
      }
      blob = wavs.at(-1).blob();
      if (previewURL) URL.revokeObjectURL(previewURL);
      previewURL = URL.createObjectURL(blob);
      previewKey = key;
      player.src = previewURL;
      player.hidden = false;
      if (mode === 'preview') {
        stopLive();
        await player.play().catch(() => {});
      } else if (includeStems) {
        timelineURL = showDownload(byId('timeline-download'), makeZip(names, wavs),
          'Engine_Timeline_STEMS.zip', timelineURL, true);
      } else {
        timelineURL = showDownload(byId('timeline-download'), blob, 'Engine_Mix.wav', timelineURL, true);
      }
    }
    renderStatus.textContent = (frames / SAMPLE_RATE) + '초 · 48 kHz / 24 bit ' + (includeStems ? 'STEM ZIP' : 'WAV') + ' 준비 완료';
  } catch (error) {
    renderStatus.textContent = '렌더에 실패했어. ' + error.message;
    console.error(error);
  } finally {
    engine?.destroy();
    rendering = false;
    refreshButtons();
  }
}

byId('preview-curve').onclick = () => renderTimeline('preview');
byId('render-wav').onclick = () => renderTimeline('wav');
byId('render-stems').onclick = () => renderTimeline('stems');
defaultCurves();
updateControls();
loadDemo();
