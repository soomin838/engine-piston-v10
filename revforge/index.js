// Revforge pour JavaScript : la voiture et le son de son moteur, dans le WebAssembly de la bibliothèque (revforge.h).
// Une instance du module (`loadRevforge`) porte plusieurs voitures, véhicules et sons. La physique tourne dans le fil du jeu
// (`Car`, `RevforgeVehicle`) ; le son dans un AudioWorklet (`createRevforgeNode`), soit avec toute la voiture (comme le site), soit
// seul, nourri par la physique de la page à sa cadence (mode découplé, sans SharedArrayBuffer), châssis compris.

/** Les constantes de revforge.h. */
export const DRIVER = Object.freeze({ off: 0, neutral: 1, pedals: 2, autopilot: 3, externalWheels: 8 });
export const SHIFT_MODE = Object.freeze({ normal: 0, eco: 1, sport: 2, track: 3, paddles: 4 });
export const SCENARIO = Object.freeze({ city: 0, stop_and_go: 1, country: 2, motorway: 3, mountain: 4, drag: 5, track: 6, hill_start: 7, towing: 8 });
export const START = Object.freeze({ warm: 0, cold: 1, half_hour: 2, two_hours: 3 });
export const LISTENER = Object.freeze({ outside: 0, cabin: 1, bay: 2, front: 3, side: 4, far: 5, pipe: 6 });
export const SOURCES = Object.freeze(['exhaustA', 'exhaustB', 'intake', 'bay', 'underfloor', 'road', 'wheelFrontLeft', 'wheelFrontRight', 'wheelRearLeft', 'wheelRearRight']);
export const STATE_FLAGS = Object.freeze({
  running: 0x1, cranking: 0x2, stalled: 0x4, cut: 0x8, shifting: 0x10, electric: 0x20, boxBroken: 0x40, startFailed: 0x80, lugging: 0x100,
  wheels: 0x200, reversing: 0x400,
});
/** Les roues, dans cet ordre partout. */
export const WHEELS = Object.freeze(['frontLeft', 'frontRight', 'rearLeft', 'rearRight']);
/** Comment l'hôte relie ses roues (`Car.setWheels`) : le pneu de Revforge, ou le couple de ses pneus à lui. */
export const WHEEL_LINK = Object.freeze({ tyre: 0, torque: 1 });
/** Le levier d'une automatique ou d'une électrique. */
export const SELECTOR = Object.freeze({ drive: 0, neutral: 1, reverse: 2 });
/** Les sols : pour la physique du véhicule et pour les sons du châssis. */
export const GROUND = Object.freeze({ asphalt: 0, rumbleStrip: 1, kerb: 2, grass: 3, gravel: 4, gravelTrap: 5 });
export const GROUNDS = Object.freeze(['asphalt', 'rumbleStrip', 'kerb', 'grass', 'gravel', 'gravelTrap']);
/** Les carrosseries ; `car` : celle de la voiture. */
export const BODY = Object.freeze({ car: -1, city: 0, compact: 1, coupe: 2, supercar: 3, van: 4, retro: 5 });
/** Les pneus ; `body` : ceux du fichier JSON, sinon de la carrosserie. */
export const TYRE = Object.freeze({ body: -1, touring: 0, summer: 1, sport: 2, semislick: 3 });
/** Les aides du véhicule (`RevforgeVehicle.aids`), et ce qu'elles font (`output().aidsActive`). */
export const AID = Object.freeze({ abs: 0x1, traction: 0x2, stability: 0x4, all: 0x7 });
export const ABI_VERSION = 2;

const STATUS = ['ok', 'argument', 'not_found', 'version', 'state', 'memory'];

// Some AudioWorklet scopes omit TextEncoder and TextDecoder.
function encodeCString(text) {
  const value = `${text}\0`;
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value);
  const bytes = encodeURIComponent(value).replace(/%([0-9A-F]{2})/g,
    (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Uint8Array.from(bytes, character => character.charCodeAt(0));
}
const MAX_FRAMES = 8192;
const ERROR_BYTES = 268;
// revforge_car_state, revforge_sound_input, revforge_listener_pose : décalages de revforge.h (vérifiés en C++ par static_assert).
const STATE_BYTES = 120;
const INPUT_BYTES = 48;
const POSE_BYTES = 44;
// Les roues d'un hôte et le véhicule (revforge_wheels_step, revforge_wheel_torques, revforge_body_state, revforge_vehicle_mount,
// revforge_vehicle_input, revforge_vehicle_output).
const WHEELS_STEP_BYTES = 280;
const WHEEL_TORQUES_BYTES = 184;
const BODY_BYTES = 104;
const MOUNT_BYTES = 368;
const VEHICLE_INPUT_BYTES = 592;
const VEHICLE_OUTPUT_BYTES = 1280;

/** Une erreur de la bibliothèque : `code` (revforge_status), `line` et `column` dans un JSON. */
export class RevforgeError extends Error {
  constructor(code, message, line = 0, column = 0) {
    super(message || `revforge: ${code}`);
    this.name = 'RevforgeError';
    this.code = code;
    this.line = line;
    this.column = column;
  }
}

/**
 * Charge le module : `source` est une URL, des octets (ArrayBuffer, Uint8Array), un `WebAssembly.Module`, ou rien (le
 * fichier revforge.wasm à côté de ce script). Rend un `Revforge` : une instance, sa mémoire, ses voitures et ses sons.
 */
export async function loadRevforge(source) {
  const module = await compileRevforge(source);
  return new Revforge(module);
}

/** Compile le module sans l'instancier : à donner à `new Revforge(module)` ou à `createRevforgeNode`. */
export async function compileRevforge(source) {
  if (source instanceof WebAssembly.Module) return source;
  return WebAssembly.compile(await wasmBytes(source));
}

/** Les octets du module : de quoi les passer à un AudioWorklet. */
export async function wasmBytes(source) {
  if (source instanceof ArrayBuffer) return source;
  if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
  const url = source ?? new URL('./revforge.wasm', import.meta.url);
  if (typeof process !== 'undefined' && process.versions?.node && String(url).startsWith('file:')) {
    const { readFile } = await import('node:fs/promises');
    const bytes = await readFile(new URL(url));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`revforge: ${url} (${response.status})`);
  return response.arrayBuffer();
}

/** Une instance du module : sa mémoire est fixe (16 Mo), de quoi porter une quinzaine de voitures avec son. */
export class Revforge {
  constructor(module) {
    const { exports } = new WebAssembly.Instance(module, {});
    exports._initialize?.();
    this.module = module;
    this.rf = exports;
    if (exports.revforge_abi_version() !== ABI_VERSION) throw new RevforgeError(3, `revforge: ABI ${exports.revforge_abi_version()}, expected ${ABI_VERSION}`);
    this.error = exports.revforge_wasm_alloc(ERROR_BYTES);
    this.scratch = exports.revforge_wasm_alloc(Math.max(STATE_BYTES, INPUT_BYTES, POSE_BYTES, BODY_BYTES));
  }

  get version() {
    const v = this.rf.revforge_version();
    return `${v >> 16}.${(v >> 8) & 255}.${v & 255}`;
  }

  /** Les préréglages compilés : `{ id, name, description }`. */
  presets() {
    const out = [];
    for (let i = 0; i < this.rf.revforge_preset_count(); i++) {
      out.push({ id: this.string(this.rf.revforge_preset_id(i)), name: this.string(this.rf.revforge_preset_name(i)), description: this.string(this.rf.revforge_preset_description(i)) });
    }
    return out;
  }

  /** Une voiture : `{ preset }` ou `{ json }` (texte ou objet au format de presets/presets.json), `sampleRate` 0 sans son. */
  createCar(options = {}) {
    return new Car(this, options);
  }

  /** Un son sans voiture : `{ preset }` ou `{ json }` pour `setInput`, ou rien pour `pushSetup`/`pushFrame`. */
  createSound(options = {}) {
    return new Sound(this, options);
  }

  /**
   * Un véhicule (la brique de l'étape 3) : `{ preset }` ou `{ json }`, `body` (`BODY`, nom ou valeur) et `tyre` (`TYRE`). Sans son :
   * son état passe à un `Sound` (`pushVehicle`) ou à un AudioWorklet (`RevforgeNode.follow`).
   */
  createVehicle(options = {}) {
    return new RevforgeVehicle(this, options);
  }

  /** Un sol plan : `{ grade }` (pente le long de x, %), `surface` (`GROUND`). */
  createFlatTerrain(options = {}) {
    return new Terrain(this, { kind: 'flat', ...options });
  }

  /**
   * Une carte de hauteurs : `{ nx, ny, cellM, originX, originY, surface, heights }`, `heights` ligne par ligne (`heights[iy * nx + ix]`,
   * en mètres). Hors de la carte, z = 0.
   */
  createHeightTerrain(options) {
    return new Terrain(this, { kind: 'heights', ...options });
  }

  /** Le gain des pascals à la sortie numérique pour ce niveau entendu (dB(A)) : celui que le son applique lui-même. */
  toneGain(heardDbA) {
    return this.rf.revforge_tone_gain(heardDbA);
  }

  // ── Le passage de JavaScript à la mémoire du module ──

  get memory() {
    return this.rf.memory.buffer;
  }

  string(pointer) {
    if (!pointer) return null;
    const bytes = new Uint8Array(this.memory, pointer);
    let end = 0;
    while (bytes[end] !== 0) end++;
    const text = bytes.subarray(0, end);
    if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(text);
    return decodeURIComponent(Array.from(text, byte => `%${byte.toString(16).padStart(2, '0')}`).join(''));
  }

  /** Un texte C (UTF-8, fini par un zéro) dans le module : à libérer par `free`. */
  cString(text) {
    const bytes = encodeCString(text);
    const pointer = this.rf.revforge_wasm_alloc(bytes.length);
    new Uint8Array(this.memory, pointer, bytes.length).set(bytes);
    return { pointer, length: bytes.length - 1 };
  }

  free(pointer) {
    if (pointer) this.rf.revforge_wasm_free(pointer);
  }

  /** L'erreur que la dernière création a laissée. */
  lastError() {
    const view = new DataView(this.memory, this.error, ERROR_BYTES);
    const code = view.getInt32(0, true);
    return new RevforgeError(code, this.string(this.error + 12) || STATUS[code] || `revforge: ${code}`, view.getInt32(4, true), view.getInt32(8, true));
  }

  /** Crée par préréglage ou par JSON, avec `create(idPointer)` ou `createJson(textPointer, length)`. */
  make(options, create, createJson) {
    let handle;
    if (options.json !== undefined) {
      const text = typeof options.json === 'string' ? options.json : JSON.stringify(options.json);
      const { pointer, length } = this.cString(text);
      handle = createJson(pointer, length);
      this.free(pointer);
    } else if (options.preset) {
      const { pointer } = this.cString(options.preset);
      handle = create(pointer);
      this.free(pointer);
    } else {
      handle = create(0);
    }
    if (!handle) throw this.lastError();
    return handle;
  }
}

/** revforge_car_state : préparée dans la mémoire de travail, lue d'un coup. */
function prepareState(revforge) {
  new DataView(revforge.memory, revforge.scratch, STATE_BYTES).setUint32(0, STATE_BYTES, true);
  return revforge.scratch;
}

function readState(revforge) {
  const view = new DataView(revforge.memory, revforge.scratch, STATE_BYTES);
  const f = (offset) => view.getFloat32(offset, true);
  const flags = view.getUint32(104, true);
  return {
    version: view.getUint32(4, true),
    time: view.getFloat64(8, true),
    rpm: f(16), idleRpm: f(20), redlineRpm: f(24), speedMs: f(28),
    gear: view.getInt32(32, true), gears: view.getInt32(36, true),
    throttle: f(40), load: f(44), boostBar: f(48), torqueNm: f(52), powerKw: f(56),
    clutch: f(60), clutchSlipKw: f(64), wheelRpm: f(68), wheelSlipMs: f(72), turboRpm: f(76),
    coolantC: f(80), oilC: f(84), batteryV: f(88), starterA: f(92), fuelLph: f(96), levelDbA: f(100),
    flags,
    running: (flags & STATE_FLAGS.running) !== 0,
    cranking: (flags & STATE_FLAGS.cranking) !== 0,
    stalled: (flags & STATE_FLAGS.stalled) !== 0,
    // Version 2.
    carSpeedMs: f(108),
    selector: view.getInt32(112, true),
  };
}

/** Deux tampons de son dans le module, et leurs vues : réutilisés d'un rendu à l'autre. */
class Buffers {
  constructor(revforge, channels) {
    this.revforge = revforge;
    this.pointers = Array.from({ length: channels }, () => revforge.rf.revforge_wasm_alloc(MAX_FRAMES * 4));
  }
  views(frames) {
    return this.pointers.map((pointer) => new Float32Array(this.revforge.memory, pointer, frames));
  }
  free() {
    for (const pointer of this.pointers) this.revforge.free(pointer);
    this.pointers = [];
  }
}

function checkFrames(frames) {
  if (!Number.isInteger(frames) || frames <= 0 || frames > MAX_FRAMES) throw new RangeError(`revforge: frames must be 1 to ${MAX_FRAMES}`);
}

function writePose(revforge, pose) {
  const view = new DataView(revforge.memory, revforge.scratch, POSE_BYTES);
  const at = pose.position ?? [0, 0, 0];
  const forward = pose.forward ?? [0, 0, 0];
  const up = pose.up ?? [0, 0, 1];
  view.setUint32(0, POSE_BYTES, true);
  for (let i = 0; i < 3; i++) {
    view.setFloat32(4 + 4 * i, at[i] ?? 0, true);
    view.setFloat32(16 + 4 * i, forward[i] ?? 0, true);
    view.setFloat32(28 + 4 * i, up[i] ?? 0, true);
  }
  view.setFloat32(40, pose.seconds ?? 0, true);
  return revforge.scratch;
}

/** L'écoute, le volume et le niveau : communs à la voiture et au son. */
class Voice {
  /** 0 à 1 (0,7 par défaut). */
  setVolume(volume) {
    this.revforge.rf.revforge_sound_set_volume(this.voice, volume);
  }
  /** Une position toute prête : `LISTENER.outside`, `'cabin'`… */
  setListener(listener) {
    this.revforge.rf.revforge_sound_set_listener(this.voice, typeof listener === 'string' ? LISTENER[listener] : listener);
  }
  /**
   * L'écoute d'un jeu, dans le repère de la voiture (m ; x avant, y gauche, z haut) : `{ position, forward, up, seconds }`.
   * `seconds` : la durée de l'image, pour la vraie vitesse et le vrai Doppler ; 0, un saut de caméra en fondu.
   */
  setListenerPose(pose) {
    this.revforge.rf.revforge_sound_set_listener_pose(this.voice, writePose(this.revforge, pose));
  }
  /** Niveau estimé à l'écoute, dB(A), avant le volume. */
  get levelDbA() {
    return this.revforge.rf.revforge_sound_level_dba(this.voice);
  }
  /** Où est une source sur la voiture : `[x, y, z]` (m). */
  sourcePosition(source) {
    const index = typeof source === 'string' ? SOURCES.indexOf(source) : source;
    const status = this.revforge.rf.revforge_sound_source_position(this.voice, index, this.revforge.scratch);
    if (status !== 0) throw new RevforgeError(status, `revforge: source ${source}`);
    return Array.from(new Float32Array(this.revforge.memory, this.revforge.scratch, 3));
  }
  /** Les pistes sèches (Pa à 1 m), dans l'ordre de `SOURCES`. Les vues restent valables jusqu'au rendu suivant. */
  renderSources(frames) {
    checkFrames(frames);
    this.sources ??= new Buffers(this.revforge, SOURCES.length);
    const table = (this.sourceTable ??= this.revforge.rf.revforge_wasm_alloc(4 * SOURCES.length));
    new Uint32Array(this.revforge.memory, table, SOURCES.length).set(this.sources.pointers);
    this.revforge.rf.revforge_sound_render_sources(this.voice, table, frames);
    return this.sources.views(frames);
  }
}

/** Une voiture entière : sa physique, et son son si `sampleRate` n'est pas nul. Tous ses appels depuis un même fil. */
export class Car extends Voice {
  constructor(revforge, options = {}) {
    super();
    const rf = revforge.rf;
    this.revforge = revforge;
    this.sampleRate = options.sampleRate ?? 0;
    this.handle = revforge.make(
      options,
      (id) => rf.revforge_car_create(id, this.sampleRate, revforge.error),
      (text, length) => rf.revforge_car_create_json(text, length, this.sampleRate, revforge.error),
    );
    this.voice = rf.revforge_car_sound(this.handle);
    this.buffers = this.voice ? new Buffers(revforge, 2) : null;
    this.frameBytes = rf.revforge_sound_frame_bytes();
    this.setupBytes = rf.revforge_sound_setup_bytes();
  }

  /** Une autre voiture sous la même poignée, qui garde son état : `{ preset }` ou `{ json }`. */
  configure(options) {
    const rf = this.revforge.rf;
    let status;
    if (options.json !== undefined) {
      const text = typeof options.json === 'string' ? options.json : JSON.stringify(options.json);
      const { pointer, length } = this.revforge.cString(text);
      status = rf.revforge_car_configure_json(this.handle, pointer, length, this.revforge.error);
      this.revforge.free(pointer);
    } else {
      const { pointer } = this.revforge.cString(options.preset);
      status = rf.revforge_car_configure(this.handle, pointer, this.revforge.error);
      this.revforge.free(pointer);
    }
    if (status !== 0) throw this.revforge.lastError();
  }

  /** L'air du jour et le moteur au départ : `{ ambientC, altitudeM, start }` (`START`). */
  setConditions({ ambientC = 20, altitudeM = 0, start = START.warm } = {}) {
    const status = this.revforge.rf.revforge_car_set_conditions(this.handle, ambientC, altitudeM, typeof start === 'string' ? START[start] : start);
    if (status !== 0) throw new RevforgeError(status, 'revforge: conditions out of range');
  }

  get generation() {
    return this.revforge.rf.revforge_car_generation(this.handle);
  }

  setDriver(driver) {
    this.revforge.rf.revforge_car_set_driver(this.handle, typeof driver === 'string' ? DRIVER[driver] : driver);
  }
  setControls(throttle, brake = 0, clutch = 0) {
    this.revforge.rf.revforge_car_set_controls(this.handle, throttle, brake, clutch);
  }
  setManual(manual) {
    this.revforge.rf.revforge_car_set_transmission(this.handle, manual ? 1 : 0);
  }
  shift(direction) {
    this.revforge.rf.revforge_car_shift(this.handle, direction);
  }
  setShiftMode(mode) {
    this.revforge.rf.revforge_car_set_shift_mode(this.handle, typeof mode === 'string' ? SHIFT_MODE[mode] : mode);
  }
  setScenario(scenario) {
    this.revforge.rf.revforge_car_set_scenario(this.handle, typeof scenario === 'string' ? SCENARIO[scenario] : scenario);
  }
  setClutchAssist(assisted) {
    this.revforge.rf.revforge_car_set_clutch_assist(this.handle, assisted ? 1 : 0);
  }
  /** Tourne la clé et la tient ; `releaseKey` la relâche. */
  crank() {
    this.revforge.rf.revforge_car_crank(this.handle);
  }
  releaseKey() {
    this.revforge.rf.revforge_car_release_key(this.handle);
  }
  repairGearbox() {
    this.revforge.rf.revforge_car_repair_gearbox(this.handle);
  }

  /** La physique avance de `dt` secondes (pas internes de 1 ms). */
  step(dt) {
    this.revforge.rf.revforge_car_step(this.handle, dt);
  }

  // ── Les roues d'un hôte (étape 2) ──

  /** Branche les roues d'un hôte : `WHEEL_LINK.tyre` (le pneu de Revforge) ou `'torque'` (ses pneus à lui). Puis `stepWheels` seul avance. */
  setWheels(link = 'tyre') {
    const status = this.revforge.rf.revforge_car_set_wheels(this.handle, typeof link === 'string' ? WHEEL_LINK[link] : link);
    if (status !== 0) throw new RevforgeError(status, 'revforge: set_wheels');
  }
  /** Le levier d'une automatique ou d'une électrique : `SELECTOR`. */
  setSelector(selector) {
    this.revforge.rf.revforge_car_set_selector(this.handle, typeof selector === 'string' ? SELECTOR[selector] : selector);
  }
  /**
   * Un pas de l'hôte, avant son propre pas physique : `{ dt, bodyMassKg, bodySpeedMs, bodyGravityMs2, throttle, brake, handbrake,
   * ignitionOff, wheels }`, chaque roue `{ loadN, contactMs, surfaceGrip, reactionNm, reactionNmPerRad, reactionMaxNm }`. Rend
   * `wheelTorques()`.
   */
  stepWheels(step, into) {
    const rf = this.revforge.rf;
    this.wheelBlock ??= this.revforge.rf.revforge_wasm_alloc(WHEELS_STEP_BYTES + WHEEL_TORQUES_BYTES);
    const v = new DataView(this.revforge.memory, this.wheelBlock, WHEELS_STEP_BYTES);
    v.setUint32(0, WHEELS_STEP_BYTES, true);
    v.setUint32(4, step.ignitionOff ? 1 : 0, true);
    v.setFloat64(8, step.dt, true);
    v.setFloat64(16, step.bodyMassKg ?? 0, true);
    v.setFloat64(24, step.bodySpeedMs ?? 0, true);
    v.setFloat64(32, step.bodyGravityMs2 ?? 0, true);
    v.setFloat32(40, step.throttle ?? 0, true);
    v.setFloat32(44, step.brake ?? 0, true);
    v.setFloat32(48, step.handbrake ?? 0, true);
    v.setFloat32(52, 0, true);
    for (let i = 0; i < 4; i++) {
      const w = step.wheels?.[i] ?? {};
      const at = 56 + 56 * i;
      v.setFloat64(at, w.loadN ?? 0, true);
      v.setFloat64(at + 8, w.contactMs ?? 0, true);
      v.setFloat64(at + 16, w.surfaceGrip ?? 1, true);
      v.setFloat64(at + 24, w.lateralMs ?? 0, true);
      v.setFloat64(at + 32, w.reactionNm ?? 0, true);
      v.setFloat64(at + 40, w.reactionNmPerRad ?? 0, true);
      v.setFloat64(at + 48, w.reactionMaxNm ?? 0, true);
    }
    const status = rf.revforge_car_step_wheels(this.handle, this.wheelBlock);
    if (status !== 0) throw new RevforgeError(status, 'revforge: step_wheels (setWheels first)');
    return this.wheelTorques(into);
  }
  /** Ce que le dernier pas rend : `{ bodyForceN, bodySpeedMs, wheels: [{ forceN, omega, slipRatio, driveNm, brakeNm }] }`. */
  wheelTorques(into = { bodyForceN: 0, bodySpeedMs: 0, wheels: [{}, {}, {}, {}] }) {
    this.wheelBlock ??= this.revforge.rf.revforge_wasm_alloc(WHEELS_STEP_BYTES + WHEEL_TORQUES_BYTES);
    const at = this.wheelBlock + WHEELS_STEP_BYTES;
    const v = new DataView(this.revforge.memory, at, WHEEL_TORQUES_BYTES);
    v.setUint32(0, WHEEL_TORQUES_BYTES, true);
    this.revforge.rf.revforge_car_wheel_torques(this.handle, at);
    into.bodyForceN = v.getFloat64(8, true);
    into.bodySpeedMs = v.getFloat64(16, true);
    for (let i = 0; i < 4; i++) {
      const w = (into.wheels[i] ??= {});
      const o = 24 + 40 * i;
      w.forceN = v.getFloat64(o, true);
      w.omega = v.getFloat64(o + 8, true);
      w.slipRatio = v.getFloat64(o + 16, true);
      w.driveNm = v.getFloat64(o + 24, true);
      w.brakeNm = v.getFloat64(o + 32, true);
    }
    return into;
  }

  /** L'état à l'instant, lu d'un coup. */
  state() {
    this.revforge.rf.revforge_car_get_state(this.handle, prepareState(this.revforge));
    return readState(this.revforge);
  }

  /** La physique avance de `frames` échantillons, puis le son les rend : `[left, right]` (vues, valables jusqu'au rendu suivant). */
  process(frames, stereo = true) {
    checkFrames(frames);
    if (!this.buffers) throw new RevforgeError(4, 'revforge: this car has no sound (sampleRate 0)');
    const [left, right] = this.buffers.pointers;
    this.revforge.rf.revforge_car_process(this.handle, left, stereo ? right : 0, frames);
    return this.buffers.views(frames);
  }

  /** Le son seul, sans avancer la physique : les états de `step` rejoints en ligne droite. */
  render(frames, stereo = true) {
    checkFrames(frames);
    if (!this.buffers) throw new RevforgeError(4, 'revforge: this car has no sound (sampleRate 0)');
    const [left, right] = this.buffers.pointers;
    this.revforge.rf.revforge_car_render(this.handle, left, stereo ? right : 0, frames);
    return this.buffers.views(frames);
  }

  /** L'état du son à l'instant, en octets (copie) : pour un son dans un autre module, un AudioWorklet par exemple. */
  soundFrame() {
    return this.copyOut(this.frameBytes, (pointer, size) => this.revforge.rf.revforge_car_sound_frame(this.handle, pointer, size));
  }

  /** La configuration du son, en octets (copie) : à renvoyer quand `generation` change. */
  soundSetup() {
    return this.copyOut(this.setupBytes, (pointer, size) => this.revforge.rf.revforge_car_sound_setup(this.handle, pointer, size));
  }

  copyOut(size, write) {
    const pointer = this.revforge.rf.revforge_wasm_alloc(size);
    const written = write(pointer, size);
    const out = new Uint8Array(this.revforge.memory, pointer, written).slice();
    this.revforge.free(pointer);
    return out;
  }

  destroy() {
    this.buffers?.free();
    this.sources?.free();
    this.revforge.free(this.sourceTable);
    this.revforge.free(this.wheelBlock);
    this.revforge.rf.revforge_car_destroy(this.handle);
    this.handle = 0;
  }
}

/** Un son sans voiture. `render*` depuis le fil audio ; le reste depuis un seul autre fil (en JavaScript, le même). */
export class Sound extends Voice {
  constructor(revforge, options = {}) {
    super();
    const rf = revforge.rf;
    this.revforge = revforge;
    this.sampleRate = options.sampleRate ?? 48000;
    this.voice = revforge.make(
      options,
      (id) => rf.revforge_sound_create(id, this.sampleRate, revforge.error),
      (text, length) => rf.revforge_sound_create_json(text, length, this.sampleRate, revforge.error),
    );
    this.buffers = new Buffers(revforge, 2);
  }

  /** L'état d'une voiture du même module. */
  pushCar(car) {
    const status = this.revforge.rf.revforge_sound_push_car(this.voice, car.handle);
    if (status !== 0) throw new RevforgeError(status, 'revforge: push_car');
  }

  /** L'état d'un véhicule du même module (moteur, boîte et les quatre roues), et sa configuration s'il a changé. */
  pushVehicle(vehicle) {
    const status = this.revforge.rf.revforge_sound_push_vehicle(this.voice, vehicle.handle);
    if (status !== 0) throw new RevforgeError(status, 'revforge: push_vehicle');
  }

  /** Les octets de `Car.soundFrame()` et `Car.soundSetup()`, venus d'un autre module. */
  pushFrame(bytes) {
    this.push(bytes, this.revforge.rf.revforge_sound_push_frame);
  }
  pushSetup(bytes) {
    this.push(bytes, this.revforge.rf.revforge_sound_push_setup);
  }

  push(bytes, call) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const pointer = this.revforge.rf.revforge_wasm_alloc(view.length);
    new Uint8Array(this.revforge.memory, pointer, view.length).set(view);
    const status = call(this.voice, pointer, view.length);
    this.revforge.free(pointer);
    if (status !== 0) throw new RevforgeError(status, 'revforge: bytes from another version, or truncated');
  }

  /**
   * Pour un jeu qui a sa propre physique : `{ time, rpm, throttle, load, boost, gear, clutch, speedMs, wheelSlipMs, cut, cranking }`.
   * `time` (s, croissant) : le son rejoint chaque état sur l'écart au précédent.
   */
  setInput(input) {
    const view = new DataView(this.revforge.memory, this.revforge.scratch, INPUT_BYTES);
    view.setUint32(0, INPUT_BYTES, true);
    view.setUint32(4, (input.cut ? 1 : 0) | (input.cranking ? 2 : 0), true);
    view.setFloat64(8, input.time ?? 0, true);
    view.setFloat32(16, input.rpm ?? 0, true);
    view.setFloat32(20, input.throttle ?? -1, true);
    view.setFloat32(24, input.load ?? 0, true);
    view.setFloat32(28, input.boost ?? 0, true);
    view.setInt32(32, input.gear ?? 0, true);
    view.setFloat32(36, input.clutch ?? 1, true);
    view.setFloat32(40, input.speedMs ?? 0, true);
    view.setFloat32(44, input.wheelSlipMs ?? 0, true);
    const status = this.revforge.rf.revforge_sound_set_input(this.voice, this.revforge.scratch);
    if (status !== 0) throw new RevforgeError(status, 'revforge: set_input');
  }

  /** `frames` échantillons : `[left, right]` (vues, valables jusqu'au rendu suivant). */
  render(frames, stereo = true) {
    checkFrames(frames);
    const [left, right] = this.buffers.pointers;
    this.revforge.rf.revforge_sound_render(this.voice, left, stereo ? right : 0, frames);
    return this.buffers.views(frames);
  }

  destroy() {
    this.buffers.free();
    this.sources?.free();
    this.revforge.free(this.sourceTable);
    this.revforge.rf.revforge_sound_destroy(this.voice);
    this.voice = 0;
  }
}

// ── Le son dans un AudioWorklet ──

/**
 * Le nœud audio : `mode` 'car' (toute la voiture dans le worklet, comme le site ; la page l'envoie en commandes) ou 'sound'
 * (le son seul ; la page garde sa physique et lui passe ses états, `follow`). `wasm` : URL, octets ou rien (revforge.wasm à
 * côté de ce script). Rend un `RevforgeNode`, déjà prêt, à connecter (`node.connect(context.destination)`).
 */
export async function createRevforgeNode(context, options = {}) {
  const bytes = await wasmBytes(options.wasm);
  await context.audioWorklet.addModule(options.worklet ?? new URL('./worklet.js', import.meta.url));
  const node = new AudioWorkletNode(context, 'revforge', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: {
      wasm: bytes,
      mode: options.mode ?? 'car',
      preset: options.preset ?? null,
      json: options.json === undefined ? null : typeof options.json === 'string' ? options.json : JSON.stringify(options.json),
      conditions: options.conditions ?? null,
      telemetryHz: options.telemetryHz ?? 30,
      measure: options.measure ?? false,
    },
  });
  const wrapped = new RevforgeNode(node, options.mode ?? 'car');
  await wrapped.ready;
  return wrapped;
}

/** Le nœud et ses commandes : chaque méthode est un message au worklet. */
export class RevforgeNode {
  constructor(node, mode) {
    this.node = node;
    this.mode = mode;
    this.state = null;
    this.onstate = null;
    this.sentGeneration = -1;
    this.followed = null;
    this.stats = null;
    this.onstats = null;
    this.ready = new Promise((resolve, reject) => {
      node.port.onmessage = ({ data }) => {
        if (data.type === 'ready') resolve(this);
        else if (data.type === 'error') reject(new Error(data.message));
        else if (data.type === 'stats') {
          this.stats = data.stats;
          this.onstats?.(data.stats);
        } else if (data.type === 'state') {
          this.state = data.state;
          this.onstate?.(data.state);
        }
      };
    });
  }

  connect(destination) {
    return this.node.connect(destination);
  }
  disconnect() {
    this.node.disconnect();
  }
  send(message, transfer) {
    this.node.port.postMessage(message, transfer ?? []);
  }

  // Mode 'car' : les commandes de la voiture.
  setDriver(driver) { this.send({ type: 'driver', driver: typeof driver === 'string' ? DRIVER[driver] : driver }); }
  setControls(throttle, brake = 0, clutch = 0) { this.send({ type: 'controls', throttle, brake, clutch }); }
  setManual(manual) { this.send({ type: 'manual', manual }); }
  shift(direction) { this.send({ type: 'shift', direction }); }
  setShiftMode(mode) { this.send({ type: 'shiftMode', mode: typeof mode === 'string' ? SHIFT_MODE[mode] : mode }); }
  crank() { this.send({ type: 'crank' }); }
  releaseKey() { this.send({ type: 'releaseKey' }); }
  configure(options) { this.send({ type: 'configure', preset: options.preset ?? null, json: options.json === undefined ? null : typeof options.json === 'string' ? options.json : JSON.stringify(options.json) }); }
  setConditions(conditions) { this.send({ type: 'conditions', conditions }); }

  // Les deux modes : l'écoute et le volume.
  setVolume(volume) { this.send({ type: 'volume', volume }); }
  setListener(listener) { this.send({ type: 'listener', listener: typeof listener === 'string' ? LISTENER[listener] : listener }); }
  setListenerPose(pose) { this.send({ type: 'pose', pose }); }

  // Mode 'sound' : les états de la physique de la page.
  /**
   * À chaque pas de la physique : l'état de `car`, une `Car` sans son ou un `RevforgeVehicle` (moteur, boîte et quatre roues), dans la
   * page, et sa configuration si elle a changé ou si c'est une autre voiture.
   */
  follow(car) {
    if (car !== this.followed || car.generation !== this.sentGeneration) {
      const setup = car.soundSetup();
      this.send({ type: 'setup', bytes: setup.buffer }, [setup.buffer]);
      this.sentGeneration = car.generation;
      this.followed = car;
    }
    const frame = car.soundFrame();
    this.send({ type: 'frame', bytes: frame.buffer }, [frame.buffer]);
  }
  /** Un son piloté par une physique qui n'est pas celle de Revforge (`Sound.setInput`). */
  setInput(input) { this.send({ type: 'input', input }); }
}

// ── Le véhicule (étape 3) et les sols du châssis de référence ──
// Les décalages de revforge_body_state, revforge_vehicle_mount, revforge_vehicle_input, revforge_vehicle_output et
// revforge_ground_contact : ceux de revforge.h, tenus par les static_assert de core/src/revforge_c.cpp.

const vec = (view, at) => [view.getFloat64(at, true), view.getFloat64(at + 8, true), view.getFloat64(at + 16, true)];

function writeVec(view, at, v) {
  view.setFloat64(at, v?.[0] ?? 0, true);
  view.setFloat64(at + 8, v?.[1] ?? 0, true);
  view.setFloat64(at + 16, v?.[2] ?? 0, true);
}

/** `{ position, orientation: [w, x, y, z], velocity, angularVelocity }` (monde) dans un revforge_body_state. */
function writeBody(view, at, body) {
  writeVec(view, at, body.position);
  const q = body.orientation ?? [1, 0, 0, 0];
  for (let i = 0; i < 4; i++) view.setFloat64(at + 24 + 8 * i, q[i] ?? 0, true);
  writeVec(view, at + 56, body.velocity);
  writeVec(view, at + 80, body.angularVelocity);
}

function readBody(view, at, into = {}) {
  into.position = vec(view, at);
  into.orientation = [view.getFloat64(at + 24, true), view.getFloat64(at + 32, true), view.getFloat64(at + 40, true), view.getFloat64(at + 48, true)];
  into.velocity = vec(view, at + 56);
  into.angularVelocity = vec(view, at + 80);
  return into;
}

function writeControls(view, at, c = {}) {
  view.setFloat64(at, c.steeringWheelRad ?? 0, true);
  view.setFloat64(at + 8, c.throttle ?? 0, true);
  view.setFloat64(at + 16, c.brake ?? 0, true);
  view.setFloat64(at + 24, c.handbrake ?? 0, true);
  view.setUint32(at + 32, c.ignitionOff ? 1 : 0, true);
  view.setUint32(at + 36, 0, true);
}

const groundOf = (g) => (typeof g === 'string' ? GROUND[g] : (g ?? 0));

function writeContact(view, at, g = {}) {
  view.setInt32(at, g.hit ? 1 : 0, true);
  view.setInt32(at + 4, groundOf(g.surface), true);
  view.setFloat64(at + 8, g.distanceM ?? 0, true);
  writeVec(view, at + 16, g.point);
  writeVec(view, at + 40, g.normal ?? [0, 0, 1]);
  writeVec(view, at + 64, g.velocity);
  view.setFloat64(at + 88, g.grip ?? 1, true);
}

function readContact(view, at) {
  return {
    hit: view.getInt32(at, true) !== 0, surface: view.getInt32(at + 4, true), distanceM: view.getFloat64(at + 8, true),
    point: vec(view, at + 16), normal: vec(view, at + 40), velocity: vec(view, at + 64), grip: view.getFloat64(at + 88, true),
  };
}

/** Un revforge_wheel_state lu dans `w` (réutilisé : rien n'est créé d'un pas à l'autre que ses vecteurs). */
function readWheel(view, at, w) {
  w.force = vec(view, at);
  w.point = vec(view, at + 24);
  w.center = vec(view, at + 48);
  w.spinAngle = view.getFloat64(at + 72, true);
  w.omega = view.getFloat64(at + 80, true);
  w.steer = view.getFloat64(at + 88, true);
  w.camber = view.getFloat64(at + 96, true);
  w.slipRatio = view.getFloat64(at + 104, true);
  w.slipAngle = view.getFloat64(at + 112, true);
  w.slipSpeedX = view.getFloat64(at + 120, true);
  w.slipSpeedY = view.getFloat64(at + 128, true);
  w.loadN = view.getFloat64(at + 136, true);
  w.tyreForceX = view.getFloat64(at + 144, true);
  w.tyreForceY = view.getFloat64(at + 152, true);
  w.peakForceX = view.getFloat64(at + 160, true);
  w.peakForceY = view.getFloat64(at + 168, true);
  w.alignNm = view.getFloat64(at + 176, true);
  w.gripUsed = view.getFloat64(at + 184, true);
  w.travelM = view.getFloat64(at + 192, true);
  w.travelMs = view.getFloat64(at + 200, true);
  w.bumpStopN = view.getFloat64(at + 208, true);
  w.reliefM = view.getFloat64(at + 216, true);
  w.driveNm = view.getFloat64(at + 224, true);
  w.brakeNm = view.getFloat64(at + 232, true);
  w.brakePressure = view.getFloat64(at + 240, true);
  w.contact = view.getInt32(at + 248, true) !== 0;
  w.surface = view.getInt32(at + 252, true);
  w.absActive = view.getInt32(at + 256, true) !== 0;
  return w;
}

function aidsOf(aids) {
  if (typeof aids === 'number') return aids & AID.all;
  return (aids.abs ? AID.abs : 0) | (aids.traction ? AID.traction : 0) | (aids.stability ? AID.stability : 0);
}

/**
 * La brique véhicule : le jeu garde la caisse suspendue, Revforge les roues, les pneus, la suspension, la direction, les freins, les
 * aides et le groupe. Sans moteur physique, `stepAlone` fait rouler le châssis de référence sur un `Terrain`. Tous ses appels depuis un
 * même fil ; un pas n'alloue rien dans le module.
 */
export class RevforgeVehicle {
  constructor(revforge, options = {}) {
    const rf = revforge.rf;
    this.revforge = revforge;
    const body = typeof options.body === 'string' ? BODY[options.body] : (options.body ?? BODY.car);
    const tyre = typeof options.tyre === 'string' ? TYRE[options.tyre] : (options.tyre ?? TYRE.body);
    this.handle = revforge.make(
      options,
      (id) => rf.revforge_vehicle_create(id, body, tyre, revforge.error),
      (text, length) => rf.revforge_vehicle_create_json(text, length, body, tyre, revforge.error),
    );
    // Ses blocs de travail : l'entrée d'un pas (et ses commandes), la sortie, la pose.
    this.block = rf.revforge_wasm_alloc(VEHICLE_INPUT_BYTES + VEHICLE_OUTPUT_BYTES + MOUNT_BYTES);
    new Uint8Array(revforge.memory, this.block, VEHICLE_INPUT_BYTES + VEHICLE_OUTPUT_BYTES + MOUNT_BYTES).fill(0);
    this.outputAt = this.block + VEHICLE_INPUT_BYTES;
    this.mountAt = this.outputAt + VEHICLE_OUTPUT_BYTES;
    this.frameBytes = rf.revforge_sound_frame_bytes();
    this.setupBytes = rf.revforge_sound_setup_bytes();
    this.readMount();
  }

  /** Une autre voiture sous la même poignée, posée à l'arrêt où était la caisse : `{ preset }` ou `{ json }`, `body`, `tyre`. */
  configure(options = {}) {
    const { rf } = this.revforge;
    const body = typeof options.body === 'string' ? BODY[options.body] : (options.body ?? BODY.car);
    const tyre = typeof options.tyre === 'string' ? TYRE[options.tyre] : (options.tyre ?? TYRE.body);
    let status;
    if (options.json !== undefined) {
      const text = typeof options.json === 'string' ? options.json : JSON.stringify(options.json);
      const { pointer, length } = this.revforge.cString(text);
      status = rf.revforge_vehicle_configure_json(this.handle, pointer, length, body, tyre, this.revforge.error);
      this.revforge.free(pointer);
    } else {
      const { pointer } = this.revforge.cString(options.preset);
      status = rf.revforge_vehicle_configure(this.handle, pointer, body, tyre, this.revforge.error);
      this.revforge.free(pointer);
    }
    if (status !== 0) throw this.revforge.lastError();
    this.readMount();
  }

  readMount() {
    const v = new DataView(this.revforge.memory, this.mountAt, MOUNT_BYTES);
    v.setUint32(0, MOUNT_BYTES, true);
    this.revforge.rf.revforge_vehicle_get_mount(this.handle, this.mountAt);
    const d = (at) => v.getFloat64(at, true);
    const pair = (at) => [d(at), d(at + 8)];
    /** Ce qu'il faut au montage (revforge_vehicle_mount). */
    this.mount = {
      body: v.getInt32(4, true), tyre: v.getInt32(8, true), gears: v.getInt32(12, true),
      sprungMassKg: d(16), inertia: vec(v, 24), massKg: d(48),
      attachment: [0, 1, 2, 3].map((i) => vec(v, 56 + 24 * i)), suspensionAxis: vec(v, 152), rayLengthM: d(176), rideHeightM: d(184),
      wheelbaseM: d(192), axleXM: pair(200), halfTrackM: pair(216), tyreRadiusM: pair(232), bumpTravelM: pair(248), reboundTravelM: pair(264),
      maxSteerRad: d(280), steeringRatio: d(288), acousticOffset: vec(v, 296),
      bodyLengthM: d(320), bodyWidthM: d(328), bodyHeightM: d(336), seat: vec(v, 344),
    };
    return this.mount;
  }

  get generation() {
    return this.revforge.rf.revforge_vehicle_generation(this.handle);
  }

  /** Les aides en marche : `{ abs, traction, stability }`. On les règle par un tel objet, ou par `AID`. */
  get aids() {
    const a = this.revforge.rf.revforge_vehicle_aids(this.handle);
    return { abs: (a & AID.abs) !== 0, traction: (a & AID.traction) !== 0, stability: (a & AID.stability) !== 0 };
  }
  set aids(aids) {
    this.revforge.rf.revforge_vehicle_set_aids(this.handle, aidsOf(aids));
  }

  /** Les aides de la manette et du clavier : coupées pour un volant. */
  setSteeringAssist(enabled) {
    this.revforge.rf.revforge_vehicle_set_steering_assist(this.handle, enabled ? 1 : 0);
  }
  /** L'angle de volant (rad) pour une commande de −1 à 1 (positive à gauche), une fois par pas de `dt` secondes. */
  assistSteering(input, dt) {
    return this.revforge.rf.revforge_vehicle_assist_steering(this.handle, input, dt);
  }

  /** Pose la caisse : `{ position, orientation: [w, x, y, z], velocity, angularVelocity }` (monde, au centre de gravité suspendu). */
  place(body) {
    const at = this.revforge.scratch;
    writeBody(new DataView(this.revforge.memory, at, BODY_BYTES), 0, body);
    this.revforge.rf.revforge_vehicle_place(this.handle, at);
  }

  /**
   * Un pas de l'hôte, avant son propre pas physique : `{ dt, body, gravity, wind, controls, ground }`, `ground` les quatre contacts
   * `{ hit, surface, point, normal, velocity, grip }`. Il applique ensuite `force` et `torque` de la sortie rendue.
   */
  step(input, into) {
    const v = new DataView(this.revforge.memory, this.block, VEHICLE_INPUT_BYTES);
    v.setUint32(0, VEHICLE_INPUT_BYTES, true);
    v.setFloat64(8, input.dt, true);
    writeBody(v, 16, input.body);
    writeVec(v, 120, input.gravity);
    writeVec(v, 144, input.wind);
    writeControls(v, 168, input.controls);
    for (let i = 0; i < 4; i++) writeContact(v, 208 + 96 * i, input.ground?.[i]);
    const status = this.revforge.rf.revforge_vehicle_step(this.handle, this.block);
    if (status !== 0) throw new RevforgeError(status, 'revforge: vehicle step');
    return this.output(into);
  }

  /** Le châssis de référence : la caisse livrée à elle-même sur ce sol, pendant `dt` secondes. `controls` comme pour `step`. */
  stepAlone(dt, controls, terrain) {
    const v = new DataView(this.revforge.memory, this.block, VEHICLE_INPUT_BYTES);
    writeControls(v, 168, controls);
    const status = this.revforge.rf.revforge_vehicle_step_alone(this.handle, dt, this.block + 168, terrain.handle);
    if (status !== 0) throw new RevforgeError(status, 'revforge: step_alone');
  }

  /**
   * Ce que rend le dernier pas : `{ time, aidsActive, abs, traction, stability, force, torque, body, acceleration, steeringTorqueNm,
   * yawTarget, sideslip, steeringWheelRad, wheels }`. `into` : un objet rendu par un appel précédent, rempli à nouveau.
   */
  output(into = { body: {}, wheels: [{}, {}, {}, {}] }) {
    const v = new DataView(this.revforge.memory, this.outputAt, VEHICLE_OUTPUT_BYTES);
    v.setUint32(0, VEHICLE_OUTPUT_BYTES, true);
    this.revforge.rf.revforge_vehicle_get_output(this.handle, this.outputAt);
    const aids = v.getUint32(4, true);
    into.aidsActive = aids;
    into.abs = (aids & AID.abs) !== 0;
    into.traction = (aids & AID.traction) !== 0;
    into.stability = (aids & AID.stability) !== 0;
    into.time = v.getFloat64(8, true);
    into.force = vec(v, 16);
    into.torque = vec(v, 40);
    readBody(v, 64, (into.body ??= {}));
    into.acceleration = vec(v, 168);
    into.steeringTorqueNm = v.getFloat64(192, true);
    into.yawTarget = v.getFloat64(200, true);
    into.sideslip = v.getFloat64(208, true);
    into.steeringWheelRad = v.getFloat64(216, true);
    into.wheels ??= [{}, {}, {}, {}];
    for (let i = 0; i < 4; i++) readWheel(v, 224 + 264 * i, (into.wheels[i] ??= {}));
    return into;
  }

  /** Les octets bruts de la sortie (revforge_vehicle_output), tels quels : pour comparer ou transmettre. */
  outputBytes() {
    const v = new DataView(this.revforge.memory, this.outputAt, VEHICLE_OUTPUT_BYTES);
    v.setUint32(0, VEHICLE_OUTPUT_BYTES, true);
    this.revforge.rf.revforge_vehicle_get_output(this.handle, this.outputAt);
    return new Uint8Array(this.revforge.memory, this.outputAt, VEHICLE_OUTPUT_BYTES).slice();
  }

  /** Le moteur, la boîte, la consommation : comme `Car.state()` (`carSpeedMs` signée). */
  carState() {
    this.revforge.rf.revforge_vehicle_get_car_state(this.handle, prepareState(this.revforge));
    return readState(this.revforge);
  }

  crank() {
    this.revforge.rf.revforge_vehicle_crank(this.handle);
  }
  releaseKey() {
    this.revforge.rf.revforge_vehicle_release_key(this.handle);
  }
  setManual(manual) {
    this.revforge.rf.revforge_vehicle_set_transmission(this.handle, manual ? 1 : 0);
  }
  /** Manuelle : +1 monte, −1 descend ; sous le point mort, la marche arrière, presque arrêté. */
  shift(direction) {
    this.revforge.rf.revforge_vehicle_shift(this.handle, direction);
  }
  /** Automatique ou électrique : `SELECTOR`. */
  setSelector(selector) {
    this.revforge.rf.revforge_vehicle_set_selector(this.handle, typeof selector === 'string' ? SELECTOR[selector] : selector);
  }
  setClutch(pedal) {
    this.revforge.rf.revforge_vehicle_set_clutch(this.handle, pedal);
  }
  setClutchAssist(assisted) {
    this.revforge.rf.revforge_vehicle_set_clutch_assist(this.handle, assisted ? 1 : 0);
  }
  setShiftMode(mode) {
    this.revforge.rf.revforge_vehicle_set_shift_mode(this.handle, typeof mode === 'string' ? SHIFT_MODE[mode] : mode);
  }

  /** L'état du son en octets (copie), châssis compris : pour un son dans un autre module, un AudioWorklet (`RevforgeNode.follow`). */
  soundFrame() {
    return copyOut(this.revforge, this.frameBytes, (pointer, size) => this.revforge.rf.revforge_vehicle_sound_frame(this.handle, pointer, size));
  }
  /** La configuration du son en octets (copie) : à renvoyer quand `generation` change. */
  soundSetup() {
    return copyOut(this.revforge, this.setupBytes, (pointer, size) => this.revforge.rf.revforge_vehicle_sound_setup(this.handle, pointer, size));
  }

  destroy() {
    this.revforge.free(this.block);
    this.revforge.rf.revforge_vehicle_destroy(this.handle);
    this.handle = 0;
  }
}

function copyOut(revforge, size, write) {
  const pointer = revforge.rf.revforge_wasm_alloc(size);
  const written = write(pointer, size);
  const out = new Uint8Array(revforge.memory, pointer, written).slice();
  revforge.free(pointer);
  return out;
}

/** Un sol du châssis de référence, et des rayons qu'un hôte peut y lancer. */
export class Terrain {
  constructor(revforge, options) {
    const rf = revforge.rf;
    this.revforge = revforge;
    const surface = groundOf(options.surface);
    if (options.kind === 'flat') {
      this.handle = rf.revforge_terrain_create_flat(options.grade ?? 0, surface, revforge.error);
    } else {
      const { nx, ny } = options;
      this.handle = rf.revforge_terrain_create_heights(nx, ny, options.cellM, options.originX ?? 0, options.originY ?? 0, surface, revforge.error);
      if (this.handle && options.heights) this.setHeights(options.heights);
    }
    if (!this.handle) throw revforge.lastError();
    this.nx = options.nx ?? 0;
    this.ny = options.ny ?? 0;
    this.probeAt = rf.revforge_wasm_alloc(48 + 96);
  }

  /** Les hauteurs (m), ligne par ligne : `heights[iy * nx + ix]`. */
  setHeights(heights) {
    const count = heights.length;
    const pointer = this.revforge.rf.revforge_wasm_alloc(8 * count);
    new Float64Array(this.revforge.memory, pointer, count).set(heights);
    const status = this.revforge.rf.revforge_terrain_set_heights(this.handle, pointer, count);
    this.revforge.free(pointer);
    if (status !== 0) throw new RevforgeError(status, 'revforge: heights (nx × ny values on a height map)');
  }

  /** Une bande d'un autre revêtement (`GROUND`), de x0 à x1 et de y0 à y1 ; la dernière posée l'emporte. */
  addPatch(x0, x1, y0, y1, surface) {
    const status = this.revforge.rf.revforge_terrain_add_patch(this.handle, x0, x1, y0, y1, groundOf(surface));
    if (status !== 0) throw new RevforgeError(status, 'revforge: patch (32 at most)');
  }

  height(x, y) {
    return this.revforge.rf.revforge_terrain_height(this.handle, x, y);
  }

  /** Le revêtement sous ce point : sa valeur (`GROUND`) ; `GROUNDS[valeur]` en donne le nom. */
  surfaceAt(x, y) {
    return this.revforge.rf.revforge_terrain_surface(this.handle, x, y);
  }

  /** Un rayon : `{ hit, surface, distanceM, point, normal, velocity, grip }`, à passer tel quel dans `ground` de `RevforgeVehicle.step`. */
  probe(origin, direction, reach) {
    const v = new DataView(this.revforge.memory, this.probeAt, 48 + 96);
    writeVec(v, 0, origin);
    writeVec(v, 24, direction);
    this.revforge.rf.revforge_terrain_probe(this.handle, this.probeAt, this.probeAt + 24, reach, this.probeAt + 48);
    return readContact(v, 48);
  }

  destroy() {
    this.revforge.free(this.probeAt);
    this.revforge.rf.revforge_terrain_destroy(this.handle);
    this.handle = 0;
  }
}
