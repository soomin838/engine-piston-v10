import {ABI_VERSION, wasmBytes} from './revforge/index.js';

export const SAMPLE_RATE = 48000;
export const MAX_RPM = 12000;
export const MAX_CYLINDERS = 12;

const BOXER_4 = {order: [1, 3, 2, 4], bankByCylinder: [0, 1, 0, 1], singleCollector: true, crankLayout: 'boxer'};
const V8_EXHAUST = {bankByCylinder: [0, 1, 0, 1, 0, 1, 0, 1], bankWidth: .24};

export const ENGINE_TYPES = {
  single: {name: '단기통', order: [1]},
  twin: {name: '2기통', order: [1, 2], reference: '360° 균등 점화'},
  triple: {name: '3기통', order: [1, 2, 3], reference: 'Ford 1.0 EcoBoost'},
  v4: {name: 'V4 · 트윈 펄스', order: [1, 3, 2, 4], bankByCylinder: [0, 0, 1, 1],
    intervals: [90, 200, 90, 340], singleCollector: true, cylinderCc: 276, reference: 'Ducati Twin Pulse · 실린더 번호는 앱 기준'},
  i4: {name: '직렬 4기통', order: [1, 3, 4, 2], reference: 'BMW N20'},
  boxer4: {...BOXER_4, name: '복서 4기통 · 등길이 배기', headers: [.62, .62], reference: '같은 길이로 배기 합류'},
  boxer4Unequal: {...BOXER_4, name: '복서 4기통 · 비등길이 배기',
    headers: [.48, 1.05], reference: '매니폴드 길이 0.48 m / 1.05 m · 사운드 디자인 값'},
  i5: {name: '5기통', order: [1, 2, 4, 5, 3], reference: 'Audi 2.5 TFSI'},
  i6: {name: '직렬 6기통', order: [1, 5, 3, 6, 2, 4], reference: 'BMW N55'},
  v6: {name: 'V6', order: [1, 4, 3, 6, 2, 5], bankByCylinder: [0, 0, 0, 1, 1, 1],
    reference: 'Audi 3.0 TFSI'},
  v8: {...V8_EXHAUST, name: 'V8 · 크로스플레인', order: [1, 8, 4, 3, 6, 5, 7, 2],
    headers: [.50, .86], reference: 'Chevrolet Small Block · 1–8–4–3–6–5–7–2'},
  v8Flat: {...V8_EXHAUST, name: 'V8 · 플랫플레인', order: [1, 2, 7, 8, 3, 4, 5, 6],
    headers: [.62, .62], reference: '좌우 뱅크 교대 점화 · 일반 모델'},
  v10: {name: 'V10 · Audi R8', order: [1, 6, 5, 10, 2, 7, 3, 8, 4, 9],
    bankByCylinder: [0, 0, 0, 0, 0, 1, 1, 1, 1, 1],
    intervals: [90, 54, 90, 54, 90, 54, 90, 54, 90, 54], cylinderCc: 520, reference: 'Audi R8 5.2 FSI'},
  f1V10: {name: 'F1 스타일 V10', order: [1, 6, 5, 10, 2, 7, 3, 8, 4, 9],
    bankByCylinder: [0, 0, 0, 0, 0, 1, 1, 1, 1, 1], bankWidth: .12, headers: [.48, .48], cylinderCc: 300,
    reference: '72° 균등 점화 · 일반 모델'},
  v12: {name: 'V12', order: [1, 7, 5, 11, 3, 9, 6, 12, 2, 8, 4, 10],
    bankByCylinder: [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1], reference: 'BMW N73/N74'},
};

const AUTO_TYPES = {1: 'single', 2: 'twin', 3: 'triple', 4: 'i4', 5: 'i5', 6: 'i6', 8: 'v8', 10: 'v10', 12: 'v12'};

export function engineLayout(type, sampleCount) {
  const model = ENGINE_TYPES[type === 'auto' ? AUTO_TYPES[sampleCount] : type];
  return model ?? {
    order: Array.from({length: sampleCount}, (_, index) => index + 1),
    reference: '균등 점화 · 실린더 번호순',
  };
}

export function firingIntervals(layout) {
  return layout.intervals ?? layout.order.map(() => 720 / layout.order.length);
}

let audioBytes;
export function loadAudioBytes() {
  return audioBytes ??= wasmBytes().catch(error => {
    audioBytes = undefined;
    throw error;
  });
}

// SoundSetup offsets from Revforge 94c930d (ABI 2): BlobHeader + EngineProfile.
const PROFILE = {cylinders: 16, firing: 32, header: 160, count: 224, pops: 256, popForce: 260, bank: 328};

function physicalProfile(revforge, layout) {
  const cylinders = layout.order.length;
  const json = {
    id: 'piston_studio', name: 'Piston Studio', description: 'Engine audio',
    cylinders, layout: layout.crankLayout ?? (layout.bankByCylinder ? 'v' : 'inline'),
    routing: layout.bankByCylinder && !layout.singleCollector ? 'dual' : 'single',
    displacementCc: cylinders * (layout.cylinderCc ?? 475),
    boreMm: layout.cylinderCc && layout.cylinderCc < 350 ? 81 : 86,
    redlineRpm: MAX_RPM, exhaust: 'stock',
    body: 'coupe', massKg: 1200, rimInch: 18, drive: 'rear', placement: 'front', insulation: 'standard',
  };
  const car = revforge.createCar({json});
  const bytes = car.soundSetup();
  car.destroy();
  const setup = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const popForce = setup.getFloat32(PROFILE.popForce, true);
  if (bytes.length !== 1752 || setup.getUint32(0, true) !== 0x53534652 ||
      setup.getUint32(4, true) !== ABI_VERSION || setup.getUint32(8, true) !== bytes.length - 16 ||
      setup.getInt32(PROFILE.cylinders, true) !== cylinders || setup.getInt32(PROFILE.count, true) !== cylinders ||
      setup.getInt32(PROFILE.pops, true) !== 0 || !(popForce > .5 && popForce < 2)) {
    throw new Error('Revforge 점화 설정 형식이 맞지 않아.');
  }
  setup.setFloat32(PROFILE.popForce, popForce * 3.2, true);
  const intervals = firingIntervals(layout);
  let degrees = 0;
  for (let i = 0; i < cylinders; i++) {
    const bank = layout.bankByCylinder?.[layout.order[i] - 1] ?? 0;
    // Revforge adds this phase to the crank angle, so a later firing uses the complementary angle.
    setup.setFloat32(PROFILE.firing + 4 * i, degrees === 0 ? 0 : 1 - degrees / 720, true);
    setup.setInt32(PROFILE.bank + 4 * i, bank, true);
    if (layout.headers) setup.setFloat32(PROFILE.header + 4 * i, layout.headers[bank], true);
    degrees += intervals[i];
  }
  const sound = revforge.createSound({json, sampleRate: SAMPLE_RATE});
  return {sound, bytes, setup};
}

export function stereoPlanes(count, frames) {
  return Array.from({length: count}, () => [new Float32Array(frames), new Float32Array(frames)]);
}

export function dampRecordedTails(samples, cylinderCount) {
  const amount = (MAX_CYLINDERS - cylinderCount) / (MAX_CYLINDERS - 1);
  if (amount <= 0) return samples;
  const attackFrames = Math.round(SAMPLE_RATE * .0065);
  const blendFrames = Math.round(SAMPLE_RATE * .0035);
  const endFadeFrames = Math.round(SAMPLE_RATE * .001);
  const lowpass = 1 - Math.exp(-2 * Math.PI * 240 / SAMPLE_RATE);

  return samples.map(pair => pair.map(channel => {
    // A forward and backward low-pass keeps the timing of the low tail.
    const body = new Float32Array(channel.length);
    let low = 0;
    for (let i = 0; i < channel.length; i++) {
      low += (channel[i] - low) * lowpass;
      body[i] = low;
    }
    low = 0;
    for (let i = body.length - 1; i >= 0; i--) {
      low += (body[i] - low) * lowpass;
      body[i] = low;
    }
    return channel.map((sample, i) => {
      const progress = Math.min(1, Math.max(0, (i - attackFrames) / blendFrames));
      const blend = amount * progress * progress * (3 - 2 * progress);
      const tail = sample + blend * (.82 * body[i] - sample);
      const endFade = Math.min(1, (channel.length - 1 - i) / endFadeFrames);
      return tail * endFade;
    });
  }));
}

class Bandpass {
  x1 = 0;
  x2 = 0;
  y1 = 0;
  y2 = 0;

  tune(frequency, q) {
    const angle = 2 * Math.PI * frequency / SAMPLE_RATE;
    const alpha = Math.sin(angle) / (2 * q);
    this.b = alpha / (1 + alpha);
    this.a1 = -2 * Math.cos(angle) / (1 + alpha);
    this.a2 = (1 - alpha) / (1 + alpha);
  }

  next(x) {
    const y = this.b * (x - this.x2) - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

const neutralLoad = .35;
const loadToneRate = 1 - Math.exp(-2 * Math.PI * 780 / SAMPLE_RATE);
const exhaustDampingRate = 1 - Math.exp(-2 * Math.PI * 780 / SAMPLE_RATE);
const limiterCycle = Math.round(SAMPLE_RATE * .076);
const limiterCut = Math.round(SAMPLE_RATE * .028);

export class Engine {
  constructor(revforge, samples, settings, seed, layout) {
    this.seed = seed >>> 0 || 1;
    this.count = layout.order.length;
    this.trackCount = this.count + 3;
    this.samples = Array.from({length: this.count}, (_, cylinder) => {
      const pool = [];
      for (let i = cylinder; i < samples.length; i += this.count) pool.push(samples[i]);
      return pool.length ? pool : [samples[cylinder % samples.length]];
    });
    this.left = new Float32Array(this.trackCount);
    this.right = new Float32Array(this.trackCount);
    this.voices = [];
    this.order = layout.order.map(cylinder => cylinder - 1);
    this.orderPosition = 0;
    this.intervals = firingIntervals(layout);
    this.bankByCylinder = layout.bankByCylinder;
    this.dualExhaust = !!layout.bankByCylinder && !layout.singleCollector;
    this.bankWidth = layout.bankWidth ?? 0;
    this.degreesUntilFiring = 0;
    this.limitFrame = 0;
    this.time = 0;
    this.liftUntil = 0;
    this.wasLifting = false;
    this.exhaustTone = [new Bandpass(), new Bandpass()];
    this.exhaustLowL = 0;
    this.exhaustLowR = 0;
    this.bodyTone = new Bandpass();
    this.mixPower = .001;
    this.levelGain = 1;
    this.outputGain = 1;
    this.firings = 0;
    this.pressureGain = revforge.toneGain(106);
    const {sound, bytes, setup} = physicalProfile(revforge, layout);
    this.sound = sound;
    this.setupBytes = bytes;
    this.setup = setup;
    this.configure(settings);
  }

  configure(settings) {
    if (!this.settings || this.settings.afterfire !== settings.afterfire) {
      this.setup.setInt32(PROFILE.pops, settings.afterfire ? 2 : 0, true);
      this.sound.pushSetup(this.setupBytes);
    }
    if (!settings.limiter) this.limitFrame = 0;
    if (!settings.afterfire) this.liftUntil = 0;
    this.settings = settings;
    for (const band of this.exhaustTone) band.tune(settings.exhaustHz, .8);
    this.bodyTone.tune(settings.bodyHz, 1.4);
  }

  destroy() {
    this.sound.destroy();
  }

  random() {
    let x = this.seed;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.seed = x >>> 0;
    return this.seed / 4294967296;
  }

  nextCylinder() {
    const index = this.order[this.orderPosition];
    this.orderPosition = (this.orderPosition + 1) % this.count;
    return index;
  }

  fire(index, fireHz, load) {
    this.firings++;
    const bank = this.bankByCylinder?.[index] ?? 0;
    const pool = this.samples[index];
    const [left, right] = pool[pool.length === 1 ? 0 : Math.floor(this.random() * pool.length)];
    const amount = this.settings.variation;
    const semitones = this.random() < .7 ? [-.7, -.5, .5, .7][Math.floor(this.random() * 4)] : 0;
    const speed = 2 ** (semitones * amount / 12);
    const randomGain = 10 ** ((Math.floor(this.random() * 61) - 30) * amount / 200);
    const lowpass = amount && this.random() < .7 ? 11500 + this.random() * 2000 : 0;
    const eq = amount && this.random() < .6 ? (10 ** ((this.random() * 4 - 2) * amount / 20) - 1) : 0;
    const eqHz = eq ? 70 + this.random() * 180 : 0;
    let width = 1;
    if (amount && this.random() < .5) {
      width += amount * (this.random() < .7 ? .1 + this.random() * .3 : -.3 + this.random() * .2);
    }
    // As pulses get closer together, fade their tails before they pile up.
    const minimumTail = Math.min(.022, Math.max(.011, .55 * left.length / SAMPLE_RATE));
    const tailLimit = Math.round(SAMPLE_RATE * Math.max(minimumTail, 3 / fireHz));
    const voiceLength = Math.min(Math.floor(left.length / speed), tailLimit);
    this.voices.push({
      index, left, right, age: 0, pos: 0, speed, duration: voiceLength,
      pan: bank ? this.bankWidth : -this.bankWidth,
      fade: Math.min(384, Math.max(1, Math.floor(voiceLength / 4))),
      gain: .33 * randomGain * (.7075 + .24 * (load - neutralLoad)) / Math.sqrt(Math.max(1, fireHz * .025)),
      low: lowpass ? 1 - Math.exp(-2 * Math.PI * lowpass / SAMPLE_RATE) : 1,
      eq, eqRate: eq ? 1 - Math.exp(-2 * Math.PI * eqHz / SAMPLE_RATE) : 0,
      stereo: width, lowL: 0, lowR: 0, eqL: 0, eqR: 0, toneL: 0, toneR: 0,
    });
    // A short release also bounds overlap when the RPM jumps mid-tail.
    if (this.voices.length > 56) {
      const oldest = this.voices.find(voice => voice.duration - voice.age > 240);
      if (oldest) {
        oldest.duration = oldest.age + 240;
        oldest.fade = 240;
      }
    }
  }

  process(stems, mix, frames, rpmFrom, rpmTo, loadFrom, loadTo) {
    const exhaustIndex = this.count;
    const bodyIndex = exhaustIndex + 1;
    const intakeIndex = bodyIndex + 1;
    const rpmStep = (rpmTo - rpmFrom) / frames;
    const loadStep = (loadTo - loadFrom) / frames;
    const {limiter, limitRpm} = this.settings;
    const bodyGain = this.pressureGain * this.settings.body;
    const intakeGain = this.pressureGain * this.settings.intake;
    const referencePower = .001 * (.94 + .2 * loadTo) ** 2;
    const activeRpm = limiter ? Math.min(rpmTo, limitRpm) : rpmTo;
    // Keep a small level rise under load and average over several firing cycles.
    const leveling = Math.min(1, activeRpm / 900);
    const correction = Math.max(.25, Math.min(2.5, (referencePower / Math.max(this.mixPower, 1e-8)) ** .52));
    const nextLevelGain = 1 + leveling * (correction - 1);
    const gainStep = (nextLevelGain - this.levelGain) / frames;
    let mixEnergy = 0;
    const seconds = frames / SAMPLE_RATE;
    // Follow Revforge's load smoothing so exhaust compensation tracks pedal changes.
    const previousExhaustLoad = this.exhaustLoad ?? loadFrom;
    this.exhaustLoad = previousExhaustLoad + (loadTo - previousExhaustLoad) * (1 - Math.exp(-seconds / .04));
    const exhaustGain = this.pressureGain * this.settings.exhaust *
      ((1 + 2.8 * neutralLoad) / (1 + 2.8 * this.exhaustLoad)) ** .75;
    this.time += seconds;
    const recentRpm = this.recentRpm ?? rpmFrom;
    const recentLoad = this.recentLoad ?? loadFrom;
    const blend = 1 - Math.exp(-seconds / .085);
    this.recentRpm = recentRpm + (activeRpm - recentRpm) * blend;
    this.recentLoad = recentLoad + (loadTo - recentLoad) * blend;
    const lifting = activeRpm >= 2400 && (recentLoad - loadTo >= .26 ||
      (recentRpm - activeRpm >= 650 && loadTo <= recentLoad + .06));
    // Revforge needs more than 120 ms of closed throttle for a reliable first bang.
    if (this.settings.afterfire && lifting && !this.wasLifting && this.time >= this.liftUntil) {
      this.liftUntil = this.time + .21;
    }
    this.wasLifting = lifting;
    this.sound.setInput({
      time: this.time, rpm: activeRpm,
      load: loadTo, throttle: this.time < this.liftUntil ? 0 : Math.max(0, (loadTo - .08) / .92), gear: 99,
      cut: limiter && rpmTo >= limitRpm - 1 && loadTo >= .26 && this.limitFrame < limiterCut,
    });
    const [exhaustA, exhaustB, intake, , underfloor] = this.sound.renderSources(frames);
    const [toneL, toneR] = this.exhaustTone;
    for (let frame = 0; frame < frames; frame++) {
      const requestedRpm = rpmFrom + frame * rpmStep;
      const rpm = limiter ? Math.min(requestedRpm, limitRpm) : requestedRpm;
      const load = loadFrom + frame * loadStep;
      const loadTone = (load - neutralLoad) * 1.05;
      const fireHz = rpm * this.count / 120;
      let cutting = false;
      if (limiter && requestedRpm >= limitRpm - 1 && load >= .26) {
        cutting = this.limitFrame < limiterCut;
        if (++this.limitFrame === limiterCycle) this.limitFrame = 0;
      } else {
        this.limitFrame = 0;
      }
      if (rpm >= 1) {
        if (this.degreesUntilFiring <= 1e-9) {
          this.degreesUntilFiring += this.intervals[this.orderPosition];
          const index = this.nextCylinder();
          if (!cutting) this.fire(index, fireHz, load);
        }
        this.degreesUntilFiring -= 6 * rpm / SAMPLE_RATE;
      } else {
        this.degreesUntilFiring = 0;
        this.orderPosition = 0;
      }

      const left = this.left;
      const right = this.right;
      left.fill(0);
      right.fill(0);
      for (let i = this.voices.length - 1; i >= 0; i--) {
        const voice = this.voices[i];
        if (voice.age >= voice.duration) {
          this.voices[i] = this.voices[this.voices.length - 1];
          this.voices.pop();
          continue;
        }
        const sample = Math.floor(voice.pos);
        const next = Math.min(sample + 1, voice.left.length - 1);
        const fraction = voice.pos - sample;
        const rawL = voice.left[sample] + fraction * (voice.left[next] - voice.left[sample]);
        const rawR = voice.right[sample] + fraction * (voice.right[next] - voice.right[sample]);
        voice.lowL += (rawL - voice.lowL) * voice.low;
        voice.lowR += (rawR - voice.lowR) * voice.low;
        voice.eqL += (voice.lowL - voice.eqL) * voice.eqRate;
        voice.eqR += (voice.lowR - voice.eqR) * voice.eqRate;
        let l = voice.lowL + voice.eqL * voice.eq;
        let r = voice.lowR + voice.eqR * voice.eq;
        voice.toneL += (l - voice.toneL) * loadToneRate;
        voice.toneR += (r - voice.toneR) * loadToneRate;
        l += (l - voice.toneL) * loadTone;
        r += (r - voice.toneR) * loadTone;
        const side = (l - r) * voice.stereo * .5;
        const mid = (l + r) * .5;
        const tail = Math.min(1, (voice.duration - voice.age) / voice.fade);
        const gain = voice.gain * tail * tail * (3 - 2 * tail) * this.settings.cylinder;
        left[voice.index] += (mid + side) * gain * (1 - voice.pan);
        right[voice.index] += (mid - side) * gain * (1 + voice.pan);
        voice.pos += voice.speed;
        voice.age++;
      }

      const dryL = this.dualExhaust ? .78 * exhaustA[frame] + .22 * exhaustB[frame] : exhaustA[frame];
      const dryR = this.dualExhaust ? .78 * exhaustB[frame] + .22 * exhaustA[frame] : dryL;
      // Damp the simulated muffler hiss on the exhaust bus.
      this.exhaustLowL += (dryL - this.exhaustLowL) * exhaustDampingRate;
      this.exhaustLowR += (dryR - this.exhaustLowR) * exhaustDampingRate;
      left[exhaustIndex] = (.28 * dryL + .72 * this.exhaustLowL + .4 * toneL.next(dryL)) * exhaustGain;
      right[exhaustIndex] = (.28 * dryR + .72 * this.exhaustLowR + .4 * toneR.next(dryR)) * exhaustGain;
      const vibration = underfloor[frame];
      left[bodyIndex] = right[bodyIndex] = (vibration + this.bodyTone.next(vibration)) * bodyGain;
      left[intakeIndex] = right[intakeIndex] = intake[frame] * intakeGain;

      let sumL = 0;
      let sumR = 0;
      let peak = 0;
      for (let track = 0; track < this.trackCount; track++) {
        sumL += left[track];
        sumR += right[track];
        peak = Math.max(peak, Math.abs(left[track]), Math.abs(right[track]));
      }
      mixEnergy += .5 * (sumL * sumL + sumR * sumR);
      const levelGain = this.levelGain + gainStep * (frame + 1);
      const targetGain = Math.min(levelGain, .93 / Math.max(peak, Math.abs(sumL), Math.abs(sumR)));
      this.outputGain = Math.min(targetGain, this.outputGain + (levelGain - this.outputGain) * .00055);
      mix[0][frame] = sumL * this.outputGain;
      mix[1][frame] = sumR * this.outputGain;
      if (stems) {
        for (let track = 0; track < this.trackCount; track++) {
          stems[track][0][frame] = left[track] * this.outputGain;
          stems[track][1][frame] = right[track] * this.outputGain;
        }
      }
    }
    const power = leveling * (mixEnergy / frames) + (1 - leveling) * referencePower;
    this.mixPower += (power - this.mixPower) * (1 - Math.exp(-seconds / .18));
    this.levelGain = nextLevelGain;
  }
}
