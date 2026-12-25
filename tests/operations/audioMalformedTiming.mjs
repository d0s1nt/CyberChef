/**
 * Timing checks for Extract Audio Metadata: small hostile files must parse quickly.
 *
 * Every case runs in a worker that is terminated on timeout, so a hang is reported as
 * a failure instead of blocking the run. It only needs the audio parser libraries, so it
 * works without node_modules, and it is not part of the generated operation test index.
 *
 * Usage: node tests/operations/audioMalformedTiming.mjs [path to CyberChef]
 *
 * @author d0s1nt
 * @copyright Crown Copyright 2025
 * @license Apache-2.0
 */
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

const LIMIT_MS = 1500;

const ascii = (s) => Array.from(s, (ch) => ch.charCodeAt(0));
const zeros = (n) => Array(n).fill(0);
const be32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const join = (...parts) => Uint8Array.from(Buffer.concat(parts.map((part) => Buffer.from(part))));
const box = (type, payload, size = payload.length + 8) => [...be32(size), ...ascii(type), ...payload];
/** An atom whose 64-bit size field declares 4 PB. */
const hugeAtom = (type, payload) => [...be32(1), ...ascii(type), ...be32(0x00100000), ...be32(0), ...payload];
const nest = (types, payload) => types.reduceRight((inner, type) => box(type, inner), payload);
const synchsafe = (n) => [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
const id3 = (version, body) => join(ascii("ID3"), [version, 0, 0], synchsafe(body.length), body);

const FTYP = box("ftyp", [...ascii("M4A "), ...be32(0)]);
const STBL = ["moov", "trak", "mdia", "minf", "stbl"];
const MANY = be32(0xffffffff);

/** CBOR arrays holding byte strings that are themselves CBOR arrays. */
function nestedCbor(levels) {
    let data = [0x81, 0x01];
    for (let i = 0; i < levels; i++) data = [0x81, 0x58, data.length, ...data];
    return data;
}

/** An esds atom with descriptors nested to the given depth. */
function nestedEsds(depth) {
    const parts = [];
    for (let left = depth * 8 - 5; left > 0; left -= 8)
        parts.push([0x03, 0x80 | ((left >> 21) & 0x7f), 0x80 | ((left >> 14) & 0x7f), 0x80 | ((left >> 7) & 0x7f), left & 0x7f, 0, 0, 0]);
    return box("esds", [...zeros(4), ...parts.flat()]);
}

/** An Ogg page that starts a new, empty stream. */
function oggStreamPage(serial) {
    return [...ascii("OggS"), ...zeros(10), ...be32(serial), ...zeros(8), 1, 0];
}

const mp4 = (...parts) => ["mp4", () => join(FTYP, ...parts)];
const CASES = {
    "MP4 ftyp declaring 4 PB": ["mp4", () => join(hugeAtom("ftyp", ascii("isom\0\0\0\0")))],
    "MP4 stts declaring 4 PB": mp4(nest(STBL, hugeAtom("stts", [...zeros(4), ...MANY]))),
    "MP4 stsz declaring 4 PB": mp4(nest(STBL, hugeAtom("stsz", [...zeros(8), ...MANY]))),
    "MP4 stsc declaring 4 PB": mp4(nest(STBL, hugeAtom("stsc", [...zeros(4), ...MANY]))),
    "MP4 stco declaring 4 PB": mp4(nest(STBL, hugeAtom("stco", [...zeros(4), ...MANY]))),
    "MP4 co64 declaring 4 PB": mp4(nest(STBL, hugeAtom("co64", [...zeros(4), ...MANY]))),
    "MP4 stsd declaring 4 PB": mp4(nest(STBL, hugeAtom("stsd", [...zeros(4), ...MANY]))),
    "MP4 keys declaring 4 PB": mp4(nest(["moov", "meta"], [...zeros(4), ...hugeAtom("keys", [...zeros(4), ...MANY])])),
    "MP4 many child atoms overrunning their parents": ["mp4", () =>
        join(FTYP, ...Array(900).fill(box("udta", box("abcd", [], 0x7fffffff))), new Uint8Array(3000000).fill(65))],
    "MP4 deeply nested descriptors": ["mp4", () =>
        join(FTYP, nest(STBL, box("stsd", [...zeros(4), ...be32(1), ...box("mp4a", [...zeros(28), ...nestedEsds(20000)])])))],
    "Nested CBOR byte strings (170 bytes)": mp4(box("uuid", [...Array(16).fill(1), ...box("cbor", nestedCbor(40))])),
    "ID3 POPM counter of 2 MB": ["mp3", () =>
        id3(3, join(ascii("POPM"), be32(2000003), [0, 0, 0, 0, 1], new Uint8Array(2000000).fill(255)))],
    "ID3 with 30000 tiny pictures": ["mp3", () =>
        id3(2, join(...Array(30000).fill([...ascii("PIC"), 0, 0, 7, 0, ...ascii("PNG"), 0, 0, 1])))],
    "Ogg with 60000 streams": ["ogg", () => join(...Array.from({ length: 60000 }, (_, i) => oggStreamPage(i)))],
};
const PARSERS = { mp4: "parseMp4BestEffort", mp3: "parseMp3", ogg: "parseOgg" };

/** Runs one case in a worker and resolves with its duration, or an error. */
function runCase(name, root) {
    return new Promise((done) => {
        const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { name, root } });
        let timer = null;
        const finish = (result) => {
            clearTimeout(timer);
            worker.terminate();
            done(result);
        };
        worker.on("error", (e) => finish({ error: String(e) }));
        worker.on("message", (message) => {
            // The clock starts once the input is built, so only parsing is timed
            if (message.ready) timer = setTimeout(() => finish({ error: `timed out after ${LIMIT_MS} ms` }), LIMIT_MS);
            else finish(message);
        });
    });
}

if (isMainThread) {
    const root = resolve(process.argv[2] || ".");
    let failed = 0;
    for (const name of Object.keys(CASES)) {
        const { error, ms } = await runCase(name, root);
        if (error) failed++;
        console.log(`${error ? "FAIL" : "ok  "} ${name}: ${error || `${ms.toFixed(1)} ms`}`);
    }
    const total = Object.keys(CASES).length;
    console.log(`${total - failed}/${total} passed`);
    process.exitCode = failed ? 1 : 0;
} else {
    const lib = pathToFileURL(`${workerData.root}/src/core/lib/`).href;
    const parsers = await import(`${lib}AudioParsers.mjs`);
    const { makeEmptyReport } = await import(`${lib}AudioMetaSchema.mjs`);
    const [type, build] = CASES[workerData.name];
    const bytes = build();
    const report = makeEmptyReport("test.bin", bytes.length, { type, mime: null });
    parentPort.postMessage({ ready: true });
    const start = performance.now();
    try {
        parsers[PARSERS[type]](bytes, report);
        parentPort.postMessage({ ms: performance.now() - start });
    } catch (e) {
        parentPort.postMessage({ error: String(e) });
    }
}
