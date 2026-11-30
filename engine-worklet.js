import {Engine, SAMPLE_RATE} from './engine-audio.js?v=2';
import {Revforge} from './revforge/index.js';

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
      }
    };
  }

  process(_inputs, [mix]) {
    const frames = mix[0].length;
    if (this.active) {
      const blend = 1 - Math.exp(-frames / (SAMPLE_RATE * .018));
      const rpm = this.rpm + (this.target.rpm - this.rpm) * blend;
      const load = this.load + (this.target.load - this.load) * blend;
      this.engine.process(mix, frames, this.rpm, rpm, this.load, load);
      if (this.announcePlayback) {
        this.announcePlayback = false;
        this.port.postMessage({type: 'playing', version: this.revforge.version});
      }
      this.rpm = rpm;
      this.load = load;
    }
    return true;
  }
}

registerProcessor('engine-monitor', EngineMonitor);
