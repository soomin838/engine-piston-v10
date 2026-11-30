import {Engine, MAX_CYLINDERS, MAX_RPM, SAMPLE_RATE, dampRecordedTails, engineLayout, firingIntervals, loadAudioBytes} from './engine-audio.js?v=2';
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
const player = byId('preview');
let samples = [];
let layout;
let context;
let liveReady;
let monitor;
let workletReady = false;
let live = false;
let starting = false;
let loading = false;
let rendering = false;
let previewURL;
let previewKey;
let timelineURL;
let curvesBeforeEdit;

const EXAMPLE_SECONDS = 14;

function refreshButtons() {
  const locked = loading || starting || rendering;
  const noSources = samples.length === 0;
  byId('reset-settings').disabled = locked;
  byId('play').disabled = noSources || live || starting || loading || rendering;
  byId('stop').disabled = !live;
  for (const id of ['preview-curve', 'render-wav']) byId(id).disabled = noSources || rendering || loading || starting;
  for (const id of ['edit-graph', 'save-graph', 'cancel-graph']) byId(id).disabled = rendering;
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
      await context.audioWorklet.addModule('./engine-worklet.js?v=2');
      workletReady = true;
    }
    const wasm = await loadAudioBytes();
    monitor = new AudioWorkletNode(context, 'engine-monitor', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: {wasm, samples: playbackSamples(), settings: settings(), layout},
    });
    monitor.port.onmessage = ({data}) => {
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

async function startLive() {
  if (starting) return;
  starting = true;
  refreshButtons();
  try {
    await beginLive();
  } catch (error) {
    liveStatus.textContent = '오디오를 시작할 수 없어. ' + error.message;
  } finally {
    starting = false;
    refreshButtons();
  }
}

function stopLive() {
  monitor?.port.postMessage({type: 'stop'});
  live = false;
  liveStatus.textContent = '';
  refreshButtons();
}

byId('play').onclick = startLive;
byId('stop').onclick = stopLive;

const GRAPH_POINTS = 601;
const GRAPH_STORAGE_KEY = 'engine-piston-v10:graph:v1';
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
    const paint = event => {
      const {left, top, width, height} = canvas.getBoundingClientRect();
      const x = (event.clientX - left - graphInsets.left) / (width - graphInsets.left - graphInsets.right);
      const y = (event.clientY - top - graphInsets.top) / (height - graphInsets.top - graphInsets.bottom);
      const i = Math.round(clamp(x, 0, 1) * (GRAPH_POINTS - 1));
      const value = 1 - clamp(y, 0, 1);
      if (previous && previous[0] !== i) {
        const [start, from] = previous;
        for (let j = Math.min(start, i); j <= Math.max(start, i); j++) {
          this.values[j] = from + (value - from) * (j - start) / (i - start);
        }
      } else {
        this.values[i] = value;
      }
      previous = [i, value];
      this.cursor = i;
      if (previewURL) clearTimelinePreview();
      this.draw();
    };
    canvas.onpointerdown = event => {
      if (!curvesBeforeEdit || rendering || !event.isPrimary || event.button !== 0) return;
      canvas.setPointerCapture(event.pointerId);
      canvas.focus({preventScroll: true});
      previous = undefined;
      paint(event);
    };
    canvas.onpointermove = event => {
      if (curvesBeforeEdit && !rendering && canvas.hasPointerCapture(event.pointerId)) paint(event);
    };
    canvas.onlostpointercapture = () => { previous = undefined; };
    canvas.onkeydown = event => {
      if (!curvesBeforeEdit || rendering) return;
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
          if (previewURL) clearTimelinePreview();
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
      ctx.fillText(EXAMPLE_SECONDS * i / 4 + 's', x, height - 6);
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
      const x = left + w * clamp(player.currentTime / EXAMPLE_SECONDS, 0, 1);
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, top + h);
      ctx.strokeStyle = '#eef5ff';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    if (curvesBeforeEdit && document.activeElement === canvas) {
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
const graphs = [rpmGraph, loadGraph];
const graphHelp = byId('graph-help');
const editGraph = byId('edit-graph');
const saveGraph = byId('save-graph');
const cancelGraph = byId('cancel-graph');

function drawGraphs() {
  graphs.forEach(graph => graph.draw());
}

function drawExample() {
  const rpmKnots = [
    [0, 3100], [.4, 3400], [2.25, 9600], [2.45, 7400], [3.2, 5900], [4.25, 5300],
    [4.8, 6500], [6.2, 10300], [6.42, 8100], [7.02, 7300], [7.2, 7850],
    [7.55, 6800], [8.6, 5700], [9, 6100], [10.65, 11000], [10.84, 8100],
    [11.65, 6900], [12.7, 5100], [EXAMPLE_SECONDS, 2300],
  ];
  const loadKnots = [
    [0, 42], [.45, 67], [2.2, 95], [2.31, 3], [4.14, 3], [4.25, 76],
    [6.18, 94], [6.28, 2], [7.06, 2], [7.14, 55], [7.22, 60], [7.31, 2],
    [8.41, 2], [8.63, 72], [10.63, 95], [10.76, 2], [12.8, 2], [EXAMPLE_SECONDS, 2],
  ];
  rpmGraph.values = curveFrom(rpmKnots.map(([time, rpm]) => [time / EXAMPLE_SECONDS, rpm / MAX_RPM]));
  loadGraph.values = curveFrom(loadKnots.map(([time, load]) => [time / EXAMPLE_SECONDS, load / 100]));
}

function restoreSavedGraphs() {
  try {
    const curves = JSON.parse(localStorage.getItem(GRAPH_STORAGE_KEY));
    if (!Array.isArray(curves) || curves.length !== graphs.length || !curves.every(values =>
      Array.isArray(values) && values.length === GRAPH_POINTS &&
      values.every(value => Number.isFinite(value) && value >= 0 && value <= 1))) return false;
    graphs.forEach((graph, i) => { graph.values = Float32Array.from(curves[i]); });
    return true;
  } catch {
    return false;
  }
}

function updateGraphEditor(message) {
  const editing = Boolean(curvesBeforeEdit);
  editGraph.hidden = editing;
  saveGraph.hidden = cancelGraph.hidden = !editing;
  for (const {canvas} of graphs) {
    canvas.classList.toggle('is-editing', editing);
    if (editing) canvas.tabIndex = 0;
    else canvas.removeAttribute('tabindex');
  }
  graphHelp.textContent = message;
  (editing ? rpmGraph.canvas : editGraph).focus({preventScroll: true});
  drawGraphs();
}

editGraph.onclick = () => {
  curvesBeforeEdit = graphs.map(graph => graph.values);
  graphs.forEach(graph => { graph.values = graph.values.slice(); });
  updateGraphEditor('RPM과 부하 그래프를 클릭하거나 드래그해 곡선을 바꿔보세요. 방향키로도 조정할 수 있습니다.');
};

saveGraph.onclick = () => {
  try {
    localStorage.setItem(GRAPH_STORAGE_KEY, JSON.stringify(graphs.map(graph => Array.from(graph.values))));
  } catch {
    graphHelp.textContent = '이 브라우저에 그래프를 저장할 수 없습니다.';
    return;
  }
  curvesBeforeEdit = undefined;
  updateGraphEditor('그래프를 이 브라우저에 저장했습니다.');
};

cancelGraph.onclick = () => {
  graphs.forEach((graph, i) => { graph.values = curvesBeforeEdit[i]; });
  curvesBeforeEdit = undefined;
  clearTimelinePreview();
  updateGraphEditor('편집을 취소했습니다.');
};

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

function showDownload(link, blob, name, previousURL) {
  if (previousURL) URL.revokeObjectURL(previousURL);
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = name;
  link.hidden = false;
  link.click();
  return url;
}

async function renderTimeline(mode) {
  if (rendering || starting) return;
  const frames = EXAMPLE_SECONDS * SAMPLE_RATE;
  const rpm = rpmGraph.values;
  const load = loadGraph.values;
  const config = settings();
  const key = JSON.stringify(config);
  rendering = true;
  refreshButtons();
  renderStatus.textContent = '그래프를 렌더링하는 중…';
  let engine;
  try {
    let blob;
    if (key === previewKey) {
      if (mode === 'preview') {
        stopLive();
        player.currentTime = 0;
        await player.play().catch(() => {});
      } else {
        timelineURL = showDownload(byId('timeline-download'), await (await fetch(previewURL)).blob(),
          'Engine_Mix.wav', timelineURL);
      }
    } else {
      const revforge = await loadRevforge(await loadAudioBytes());
      engine = new Engine(revforge, playbackSamples(), config, 18330211, layout);
      const wav = new Wav(frames);
      const mix = [new Float32Array(128), new Float32Array(128)];
      let updateAt = performance.now();
      for (let start = 0; start < frames; start += 128) {
        const n = Math.min(128, frames - start);
        const a = start / frames;
        const b = (start + n) / frames;
        engine.process(mix, n, MAX_RPM * valueAt(rpm, a), MAX_RPM * valueAt(rpm, b),
          valueAt(load, a), valueAt(load, b));
        wav.write(mix, n, frames - start);
        if (performance.now() - updateAt > 40) {
          renderStatus.textContent = '렌더링 중 · ' + Math.round(start / frames * 100) + '%';
          await new Promise(resolve => setTimeout(resolve, 0));
          updateAt = performance.now();
        }
      }
      blob = wav.blob();
      if (previewURL) URL.revokeObjectURL(previewURL);
      previewURL = URL.createObjectURL(blob);
      previewKey = key;
      player.src = previewURL;
      player.hidden = false;
      if (mode === 'preview') {
        stopLive();
        await player.play().catch(() => {});
      } else {
        timelineURL = showDownload(byId('timeline-download'), blob, 'Engine_Mix.wav', timelineURL);
      }
    }
    renderStatus.textContent = (frames / SAMPLE_RATE) + '초 · 48 kHz / 24 bit WAV 준비 완료';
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
if (restoreSavedGraphs()) graphHelp.textContent = '이 브라우저에 저장한 14초 그래프입니다.';
else drawExample();
drawGraphs();
updateControls();
loadDemo();
