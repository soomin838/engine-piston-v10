import {Engine, SAMPLE_RATE, stereoPlanes} from './engine-audio.js';
import {Revforge} from './revforge/index.js';

const CHUNK = 4096;
const MAX_RECORDING_FRAMES = SAMPLE_RATE * 60;

class EngineMonitor extends AudioWorkletProcessor {
  constructor({processorOptions}) {
    super();
    this.samples = processorOptions.samples;
    this.settings = processorOptions.settings;
    this.layout = processorOptions.layout;
    this.revforge = new Revforge(new WebAssembly.Module(processorOptions.wasm));
    this.target = {rpm: 0, load: 0};
    this.rpm = 0;
    this.load = 0;
    this.active = false;
    this.port.onmessage = ({data}) => {
      switch (data.type) {
        case 'controls':
          this.target = data.controls;
          this.settings = data.settings;
          this.engine?.configure(this.settings);
          break;
        case 'play':
          this.active = false;
          this.engine?.destroy();
          this.engine = null;
          try {
            this.engine = new Engine(this.revforge, this.samples, this.settings, data.seed, this.layout);
          } catch (error) {
            this.port.postMessage({type: 'error', message: error.message});
            break;
          }
          this.rpm = this.target.rpm;
          this.load = this.target.load;
          this.active = true;
          this.announcePlayback = true;
          break;
        case 'stop':
          this.active = false;
          break;
        case 'record':
          this.recorded = 0;
          this.startChunk();
          break;
        case 'finish':
          this.finish();
          break;
      }
    };
  }

  startChunk() {
    this.capture = stereoPlanes(this.engine.trackCount + 1, CHUNK);
    this.captured = 0;
  }

  sendChunk() {
    if (!this.captured) return;
    this.port.postMessage({type: 'chunk', tracks: this.capture, frames: this.captured},
      this.capture.flat().map(channel => channel.buffer));
  }

  finish() {
    if (!this.capture) return;
    this.sendChunk();
    this.capture = null;
    this.port.postMessage({type: 'finished', limit: this.recorded >= MAX_RECORDING_FRAMES});
  }

  process(_inputs, [mix]) {
    const frames = mix[0].length;
    const capturing = !!this.capture;
    if (capturing && this.scratch?.[0][0].length !== frames) {
      this.scratch = stereoPlanes(this.engine.trackCount, frames);
    }
    const stems = capturing ? this.scratch : null;
    if (this.active) {
      const blend = 1 - Math.exp(-frames / (SAMPLE_RATE * .018));
      const rpm = this.rpm + (this.target.rpm - this.rpm) * blend;
      const load = this.load + (this.target.load - this.load) * blend;
      this.engine.process(stems, mix, frames, this.rpm, rpm, this.load, load);
      if (this.announcePlayback) {
        this.announcePlayback = false;
        this.port.postMessage({type: 'playing', version: this.revforge.version});
      }
      this.rpm = rpm;
      this.load = load;
    } else if (stems) {
      for (const track of stems) for (const channel of track) channel.fill(0);
    }
    if (capturing) {
      const tracks = [...stems, mix];
      let offset = 0;
      while (offset < frames && this.capture) {
        const length = Math.min(frames - offset, CHUNK - this.captured, MAX_RECORDING_FRAMES - this.recorded);
        for (let i = 0; i < tracks.length; i++) {
          for (let ch = 0; ch < 2; ch++) {
            this.capture[i][ch].set(tracks[i][ch].subarray(offset, offset + length), this.captured);
          }
        }
        offset += length;
        this.captured += length;
        this.recorded += length;
        if (this.recorded >= MAX_RECORDING_FRAMES) {
          this.finish();
        } else if (this.captured === CHUNK) {
          this.sendChunk();
          this.startChunk();
        }
      }
    }
    return true;
  }
}

registerProcessor('engine-monitor', EngineMonitor);
