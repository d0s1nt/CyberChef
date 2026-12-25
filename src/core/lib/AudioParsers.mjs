/**
 * Format-specific audio metadata parsers.
 *
 * @author d0s1nt [d0s1nt@cyberchefaudio]
 * @copyright Crown Copyright 2025
 * @license Apache-2.0
 */

/* eslint-disable camelcase */

import {
    ascii4, indexOfAscii,
    u32be, u32le, u16le, u64le, synchsafeToInt, id3v2TagLength, removeUnsynchronisation,
    decodeUtf16LE, readNullTerminated, decodeText,
    safeUtf8, decodeLatin1Trim,
} from "./AudioBytes.mjs";

/** Parses MP3 metadata: ID3v2 frames, ID3v1 footer, APEv2 tags and the MPEG audio stream. */
export function parseMp3(b, report, maxTextBytes = 1024 * 512) {
    processId3v2(b, report, maxTextBytes);
    processId3v1(b, report);

    const ape = parseApeV2BestEffort(b);
    if (ape) {
        report.detections.metadata_systems.push("apev2");
        report.tags.raw.apev2 = ape;
        for (const item of ape.items || []) {
            const field = APE_TO_COMMON[item.key.toUpperCase()];
            if (field && item.value && !item.binary) report.tags.common[field] = report.tags.common[field] || item.value;
            if (item.content_type) {
                const embedded = addEmbedded(report, `apev2:${item.key}`, item.content_type, item.data_length, null, item.filename);
                if (item.image_metadata) embedded.metadata = item.image_metadata;
            }
            recordElevenLabsMetadata(report, `apev2:${item.key}`, item);
        }
    }

    const mpeg = parseMpegStream(b, id3v2TagLength(b));
    if (mpeg) {
        report.tags.raw.mpeg = mpeg;
        setCommonDuration(report, mpeg.duration_seconds);
    }
}

/** Reads an MPEG audio frame header, returning null unless every field is valid. */
function readMpegFrameHeader(b, off) {
    if (off + 4 > b.length || b[off] !== 0xff || (b[off + 1] & 0xe0) !== 0xe0) return null;
    const version = [2.5, null, 2, 1][(b[off + 1] >> 3) & 0x03];
    const layer = [null, 3, 2, 1][(b[off + 1] >> 1) & 0x03];
    const baseRate = [44100, 48000, 32000][(b[off + 2] >> 2) & 0x03];
    if (!version || !layer || !baseRate) return null;

    const bitrate = MPEG_BITRATES[version === 1 ? `1-${layer}` : layer === 1 ? "2-1" : "2-2"][b[off + 2] >> 4];
    if (!bitrate) return null;

    const sampleRate = baseRate / (version === 1 ? 1 : version === 2 ? 2 : 4);
    const padding = (b[off + 2] >> 1) & 0x01;
    const samples = layer === 1 ? 384 : layer === 3 && version !== 1 ? 576 : 1152;
    const length = layer === 1 ?
        (Math.floor(12000 * bitrate / sampleRate) + padding) * 4 :
        Math.floor(samples * 125 * bitrate / sampleRate) + padding;
    return { version, layer, bitrate, sampleRate, samples, length, mode: b[off + 3] >> 6 };
}

/** Finds the first MPEG audio frame at or shortly after start that is followed by a matching frame. */
function findMpegFrame(b, start) {
    const limit = Math.min(b.length - 4, start + 65536);
    for (let off = start; off <= limit; off++) {
        const frame = readMpegFrameHeader(b, off);
        if (!frame) continue;
        const next = readMpegFrameHeader(b, off + frame.length);
        if (next && next.version === frame.version && next.layer === frame.layer && next.sampleRate === frame.sampleRate)
            return { ...frame, off };
    }
    return null;
}

/** Summarizes the MPEG audio stream and any Xing/Info/VBRI header left by the encoder. */
function parseMpegStream(b, start) {
    const frame = findMpegFrame(b, start);
    if (!frame) return null;

    const vbr = parseMpegVbrHeader(b, frame);
    const seconds = vbr?.frames ? vbr.frames * frame.samples / frame.sampleRate : 0;
    return {
        version: `MPEG-${frame.version}`,
        layer: "I".repeat(frame.layer),
        bitrate_kbps: vbr?.bytes && seconds ? Math.round(vbr.bytes * 8 / seconds / 1000) : frame.bitrate,
        bitrate_mode: vbr?.mode || null,
        sample_rate: frame.sampleRate,
        channel_mode: ["Stereo", "Joint stereo", "Dual channel", "Mono"][frame.mode],
        first_frame_offset: frame.off,
        ...(vbr ? { header: vbr.header, frame_count: vbr.frames, encoder: vbr.encoder } : {}),
        ...(seconds ? { duration_seconds: seconds } : {}),
    };
}

/** Parses the Xing/Info or VBRI header held in the first frame of most MP3 files. */
function parseMpegVbrHeader(b, frame) {
    if (frame.layer !== 3) return null;
    const vbri = frame.off + 36;
    if (ascii4(b, vbri) === "VBRI" && vbri + 18 <= b.length)
        return { header: "VBRI", mode: "VBR", bytes: u32be(b, vbri + 10), frames: u32be(b, vbri + 14), encoder: "Fraunhofer" };

    // The header follows the side information, whose size depends on version and channels
    const mono = frame.mode === 3;
    const xing = frame.off + 4 + (frame.version === 1 ? (mono ? 17 : 32) : (mono ? 9 : 17));
    const header = ascii4(b, xing);
    if ((header !== "Xing" && header !== "Info") || xing + 8 > b.length) return null;

    const flags = u32be(b, xing + 4);
    let pos = xing + 8;
    const readField = (flag, size) => {
        if (!(flags & flag)) return null;
        const value = pos + 4 <= b.length ? u32be(b, pos) : null;
        pos += size;
        return value;
    };
    const frames = readField(0x01, 4);
    const bytes = readField(0x02, 4);
    readField(0x04, 100);
    readField(0x08, 4);
    const encoder = decodeLatin1Trim(b.slice(pos, pos + 9));
    return {
        header,
        mode: header === "Info" ? "CBR" : "VBR",
        frames,
        bytes,
        encoder: /^[A-Za-z][\x20-\x7e]{3,}$/.test(encoder) ? encoder : null,
    };
}

/** Iterates ID3v2 frames and populates the report. */
function processId3v2(b, report, maxTextBytes) {
    const id3 = parseId3v2(b);
    // Chunked files can hold several ID3 chunks; a later one must not discard an earlier one
    if (!report.tags.raw.id3v2) report.tags.raw.id3v2 = id3 ? { header: id3.header, frames: [] } : null;

    if (id3) {
        pushUnique(report.detections.metadata_systems, "id3v2");
        for (const f of id3.frames) {
            const entry = { id: f.id, size: f.size, description: ID3_FRAME_DESCRIPTIONS[f.id] || null };

            if (f.opaque) {
                entry.decoded = {
                    warning: `Frame is ${f.opaque}; contents not decoded`,
                    data_hex_preview: bytesToHex(f.data.slice(0, 64)),
                };
            } else if (f.id[0] === "T" && f.id !== "TXXX" && f.id !== "TXX") {
                const text = decodeId3TextValues(f.data);
                const encoded = decodeEncodedTextValue(text);
                const parsed = parseJsonMetadataValue(text);
                entry.decoded = encoded || parsed !== null ? {
                    value: text,
                    ...(parsed !== null ? { value_json: parsed } : {}),
                    ...(encoded ? { value_decoded: encoded } : {}),
                } : text;
                if (f.id === "TLEN") {
                    const ms = normalizeTlen(text);
                    if (ms !== null) entry.normalized_ms = ms;
                }
                mapCommonId3(report, f.id, text);
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, {
                    frame_id: f.id,
                    value: text,
                    ...(parsed !== null ? { value_json: parsed } : {}),
                    ...(encoded ? { value_decoded: encoded } : {}),
                });
            } else if (f.id === "TXXX" || f.id === "TXX") {
                const txxx = decodeTxxx(f.data);
                entry.decoded = txxx;
                pushRaw(report.tags.raw.id3v2, "txxx", txxx);
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, txxx);
            } else if (f.id === "COMM" || f.id === "COM") {
                const comm = decodeCommFrame(f.data);
                entry.decoded = comm;
                if (comm?.text && !report.tags.common.comment) report.tags.common.comment = comm.text;
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, comm);
            } else if (f.id === "GEOB" || f.id === "GEO") {
                processGeobFrame(f, entry, report);
            } else if (f.id === "APIC" || f.id === "PIC") {
                const apic = f.id === "PIC" ? decodePicFrame(f.data) : decodeApicFrame(f.data);
                entry.decoded = apic;
                pushRaw(report.tags.raw.id3v2, "apic", apic);
                if (apic?.image_length) {
                    const embedded = addEmbedded(report, `id3v2:${f.id}`, apic.mime_type, apic.image_length, apic.description, null);
                    if (apic.image_metadata) embedded.metadata = apic.image_metadata;
                }
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, apic);
            } else if (f.id === "USLT" || f.id === "ULT") {
                const uslt = decodeUsltFrame(f.data, maxTextBytes);
                entry.decoded = uslt;
                pushRaw(report.tags.raw.id3v2, "uslt", uslt);
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, uslt);
            } else if (f.id === "PRIV") {
                const priv = decodeOwnerPayload(f.data, "data", "data_length");
                entry.decoded = priv;
                pushRaw(report.tags.raw.id3v2, "priv", priv);
                recordElevenLabsMetadata(report, "id3v2:PRIV", priv);
            } else if (f.id === "UFID" || f.id === "UFI") {
                const ufid = decodeOwnerPayload(f.data, "identifier", "identifier_length");
                entry.decoded = ufid;
                pushRaw(report.tags.raw.id3v2, "ufid", ufid);
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, ufid);
            } else if (f.id === "WXXX" || f.id === "WXX") {
                const wxxx = decodeWxxxFrame(f.data);
                entry.decoded = wxxx;
                pushRaw(report.tags.raw.id3v2, "wxxx", wxxx);
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, wxxx);
            } else if (f.id[0] === "W") {
                const url = decodeUrlFrame(f.id, f.data);
                entry.decoded = url;
                pushRaw(report.tags.raw.id3v2, "urls", url);
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, url);
            } else if (f.id === "POPM" || f.id === "POP") {
                const popm = decodePopmFrame(f.data);
                entry.decoded = popm;
                pushRaw(report.tags.raw.id3v2, "popm", popm);
            } else {
                entry.decoded = {
                    data_length: f.data.length,
                    ...decodeBinaryPayload(f.data, "data"),
                };
                recordElevenLabsMetadata(report, `id3v2:${f.id}`, entry.decoded);
            }

            report.tags.raw.id3v2.frames.push(entry);
        }
    }
}

/** Decodes an ID3v2 text frame, keeping null-separated multiple values apart. */
function decodeId3TextValues(data) {
    if (!data?.length) return "";
    return joinNullSeparated(decodeText(data.slice(1), data[0]));
}

/** Joins null-separated multiple values so that they do not run together. */
function joinNullSeparated(text) {
    return text.split("\u0000").map((value) => value.trim()).filter(Boolean).join(" / ");
}

/** Sets the common duration field unless another source already provided it. */
function setCommonDuration(report, seconds) {
    if (Number.isFinite(seconds) && seconds > 0)
        report.tags.common.duration = report.tags.common.duration || `${seconds.toFixed(3)} s`;
}

/** Appends a raw metadata entry to a lazily-created array. */
function pushRaw(target, key, value) {
    if (!target[key]) target[key] = [];
    target[key].push(value);
}

/** Adds a value once to an array. */
function pushUnique(target, value) {
    if (!target.includes(value)) target.push(value);
}

/** Parses GEOB frame contents, populates entry, embedded objects, and C2PA provenance. */
function processGeobFrame(f, entry, report) {
    const source = `id3v2:${f.id}`;
    const d = f.data, enc = d[0];
    let off = 1;
    const mime = readNullTerminated(d, off, 0);
    const mimeType = decodeLatin1Trim(mime.valueBytes);
    off = mime.next;
    const file = readNullTerminated(d, off, enc);
    const filename = decodeText(file.valueBytes, enc).replace(/\u0000/g, "").trim();
    off = file.next;
    const desc = readNullTerminated(d, off, enc);
    const description = decodeText(desc.valueBytes, enc).replace(/\u0000/g, "").trim();
    off = desc.next;
    const objectBytes = d.slice(Math.min(off, d.length));
    const objLen = objectBytes.length;
    const embeddedObjectMetadata = decodeEmbeddedObjectMetadata(objectBytes, mimeType);
    const jumbf = embeddedObjectMetadata.object_jumbf;
    const binaryObjectSummary = jumbf ? {} : decodeBinaryPayload(objectBytes, "object");

    entry.geob = {
        mimeType,
        filename,
        description,
        object_bytes: objLen,
        ...(jumbf ? {} : embeddedObjectMetadata),
        ...binaryObjectSummary,
    };

    const mt = (mimeType || "").toLowerCase();
    const isC2paObject = mt.includes("c2pa") || mt.includes("jumbf") || mt.includes("application/x-c2pa-manifest-store");
    if (isC2paObject) {
        report.provenance.c2pa.present = true;
        pushUnique(report.detections.provenance_systems, "c2pa");
        report.provenance.c2pa.carrier = {
            source,
            content_type: mimeType,
            filename,
            description,
            byte_length: objLen,
        };
        applyC2paJumbfMetadata(report, jumbf);
    } else {
        recordElevenLabsMetadata(report, source, entry.geob);
    }
}

/** Number of embedded objects added per id prefix, so that numbering does not rescan the list. */
const embeddedCounts = new WeakMap();

/** Adds an embedded binary object summary without storing the payload bytes. */
function addEmbedded(report, source, contentType, byteLength, description, filename) {
    const base = source.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "embedded";
    if (!embeddedCounts.has(report)) embeddedCounts.set(report, new Map());
    const counts = embeddedCounts.get(report);
    const index = counts.get(base) || 0;
    counts.set(base, index + 1);
    const id = `${base}_${index}`;
    const entry = {
        id,
        source,
        content_type: contentType || null,
        byte_length: byteLength || 0,
        description: description || null,
        filename: filename || null,
    };
    report.embedded.push(entry);
    return entry;
}

/** Processes the 128-byte ID3v1 footer tag. */
function processId3v1(b, report) {
    const id3v1 = parseId3v1(b);
    if (!id3v1) return;

    report.detections.metadata_systems.push("id3v1");
    report.tags.raw.id3v1 = id3v1;
    mapCommon(report, id3v1, ID3V1_TO_COMMON);
}

/** Parses RIFF chunks for WAV/BWF/BW64 and AVI: LIST/INFO, bext, iXML, axml, avih, strh, ds64. */
export function parseRiffWave(b, report, maxTextBytes) {
    report.detections.metadata_systems.push("riff_info");

    const chunks = enumerateChunks(b, 12, b.length, 50000);
    const riff = { form_type: ascii4(b, 8), format: null, chunks: [], info: null, info_decoded: {}, bext: null, ixml: null, axml: null, ds64: null };

    const info = {};
    for (const c of chunks) {
        const chunkEntry = riffChunkEntry(c);
        riff.chunks.push(chunkEntry);
        processRiffChunk(b, c, chunkEntry, riff, info, report, maxTextBytes);
    }

    riff.info = Object.keys(info).length ? info : null;
    riff.info_decoded = Object.keys(riff.info_decoded).length ? riff.info_decoded : null;
    report.tags.raw.riff = riff;
    if (riff.info) mapCommon(report, riff.info, RIFF_TO_COMMON);
    if (riff.format) setCommonDuration(report, waveDuration(riff, chunks.find((c) => c.id === "data")?.size || 0));
}

/** Describes a RIFF chunk for the report, noting when the file ends before the chunk does. */
function riffChunkEntry(c) {
    return {
        id: c.id,
        size: c.truncated ? c.declared_size : c.size,
        offset: c.dataOff,
        ...(c.truncated ? { truncated: true, available_size: c.size } : {}),
    };
}

/** Parses a WAVE "fmt " chunk, including the WAVE_FORMAT_EXTENSIBLE fields. */
function parseWaveFormat(b, off, size) {
    if (size < 16) return null;
    const formatTag = u16le(b, off);
    const extensible = formatTag === 0xfffe && size >= 40;
    const codecTag = extensible ? u16le(b, off + 24) : formatTag;
    return {
        codec: WAVE_CODECS[codecTag] || `0x${codecTag.toString(16).padStart(4, "0")}`,
        format_tag: formatTag,
        channels: u16le(b, off + 2),
        sample_rate: u32le(b, off + 4),
        byte_rate: u32le(b, off + 8),
        block_align: u16le(b, off + 12),
        bits_per_sample: u16le(b, off + 14),
        ...(extensible ? { valid_bits_per_sample: u16le(b, off + 18), channel_mask: u32le(b, off + 20) } : {}),
    };
}

/** Computes WAVE duration from the sample count for compressed audio, or else from the data size. */
function waveDuration(riff, dataBytes) {
    const { codec, sample_rate, byte_rate } = riff.format;
    const samples = riff.ds64?.sample_count || riff.fact_samples;
    if (!["PCM", "IEEE float"].includes(codec) && samples && sample_rate) return samples / sample_rate;
    return byte_rate ? dataBytes / byte_rate : 0;
}

/** Parses the 64-bit sizes that RF64/BW64 files store in their ds64 chunk. */
function parseDs64(b, off, size) {
    if (size < 28) return null;
    const table = [];
    const count = Math.min(u32le(b, off + 24), Math.floor((size - 28) / 12), 1000);
    for (let i = 0, pos = off + 28; i < count; i++, pos += 12)
        table.push({ id: ascii4(b, pos), size: Number(u64le(b, pos + 4)) });
    return {
        riff_size: Number(u64le(b, off)),
        data_size: Number(u64le(b, off + 8)),
        sample_count: Number(u64le(b, off + 16)),
        table,
    };
}

/** Processes a single RIFF chunk, updating riff state and the report. */
function processRiffChunk(b, c, chunkEntry, riff, info, report, maxTextBytes) {
    if (c.id === "ds64") {
        riff.ds64 = { present: true, size: c.size, ...parseDs64(b, c.dataOff, c.size) };
        pushUnique(report.detections.metadata_systems, "bw64_ds64");
        if (report.artifact.container.type === "wav") report.artifact.container.type = "bw64";
    }

    if (c.id === "fmt ") riff.format = parseWaveFormat(b, c.dataOff, c.size);
    if (c.id === "fact" && c.size >= 4) riff.fact_samples = u32le(b, c.dataOff);

    if (c.id === "LIST") {
        const listType = ascii4(b, c.dataOff);
        chunkEntry.list_type = listType;
        chunkEntry.subchunks = [];
        for (const s of enumerateChunks(b, c.dataOff + 4, c.dataOff + c.size, 10000)) {
            const subchunk = riffChunkEntry(s);
            chunkEntry.subchunks.push(subchunk);
            if (listType === "INFO") {
                const value = decodeLatin1Trim(b.slice(s.dataOff, s.dataOff + s.size));
                const decoded = decodeEncodedTextValue(value);
                const parsed = parseJsonMetadataValue(value);
                info[s.id] = value;
                if (decoded) riff.info_decoded[s.id] = decoded;
                Object.assign(subchunk, {
                    value,
                    ...(parsed !== null ? { value_json: parsed } : {}),
                    ...(decoded ? { value_decoded: decoded } : {}),
                });
                recordElevenLabsMetadata(report, `riff:INFO:${s.id}`, subchunk);
            } else {
                processRiffChunk(b, s, subchunk, riff, info, report, maxTextBytes);
            }
        }
    }

    if (c.id === "bext") {
        pushUnique(report.detections.metadata_systems, "bwf_bext");
        riff.bext = parseBext(b, c.dataOff, c.size);
        recordElevenLabsMetadata(report, "riff:bext", riff.bext);
    }

    if (c.id === "iXML" || c.id === "axml") {
        const key = c.id === "iXML" ? "ixml" : "axml";
        pushUnique(report.detections.metadata_systems, key);
        const payload = b.slice(c.dataOff, c.dataOff + c.size);
        const xml = safeUtf8(payload.slice(0, Math.min(payload.length, maxTextBytes)));
        riff[key] = {
            xml,
            ...decodedTextField(xml, "xml_decoded"),
            truncated: payload.length > maxTextBytes,
        };
        recordElevenLabsMetadata(report, `riff:${c.id}`, riff[key]);
        report.embedded.push({
            id: `${key}_0`, source: `riff:${c.id}`, content_type: "application/xml",
            byte_length: payload.length, description: `${c.id} chunk`, filename: null,
        });
    }

    if (c.id === "id3 " || c.id === "ID3 ")
        processId3v2(b.subarray(c.dataOff, c.dataOff + c.size), report, maxTextBytes);

    if (c.id === "C2PA") {
        const jumbf = parseJumbfContainer(b.slice(c.dataOff, c.dataOff + c.size));
        recordC2paCarrier(report, {
            source: "riff:C2PA",
            content_type: C2PA_CONTENT_TYPE,
            filename: null,
            description: "C2PA chunk",
            byte_length: c.size,
        }, jumbf.boxes.length ? jumbf : null);
    }

    if (c.id === "avih") {
        pushUnique(report.detections.metadata_systems, "avi_headers");
        riff.avi_main_header = parseAviMainHeader(b, c.dataOff, c.size);
        if (riff.avi_main_header?.duration_seconds)
            report.tags.common.duration = report.tags.common.duration || `${riff.avi_main_header.duration_seconds.toFixed(3)} s`;
    }

    if (c.id === "strh") {
        pushUnique(report.detections.metadata_systems, "avi_headers");
        if (!riff.avi_stream_headers) riff.avi_stream_headers = [];
        riff.avi_stream_headers.push(parseAviStreamHeader(b, c.dataOff, c.size));
    }
}

/** Parses an AVI main header chunk. */
function parseAviMainHeader(b, off, size) {
    if (size < 40) return { warning: "AVI main header is truncated" };
    const microSecPerFrame = u32le(b, off);
    const totalFrames = u32le(b, off + 16);
    return {
        microseconds_per_frame: microSecPerFrame,
        max_bytes_per_second: u32le(b, off + 4),
        flags: u32le(b, off + 12),
        total_frames: totalFrames,
        streams: u32le(b, off + 24),
        suggested_buffer_size: u32le(b, off + 28),
        width: u32le(b, off + 32),
        height: u32le(b, off + 36),
        ...(microSecPerFrame && totalFrames ? { duration_seconds: (microSecPerFrame * totalFrames) / 1000000 } : {}),
    };
}

/** Parses an AVI stream header chunk. */
function parseAviStreamHeader(b, off, size) {
    if (size < 48) return { warning: "AVI stream header is truncated" };
    const scale = u32le(b, off + 20);
    const rate = u32le(b, off + 24);
    const length = u32le(b, off + 32);
    const type = ascii4(b, off);
    return {
        type,
        type_name: AVI_STREAM_TYPES[type] || null,
        handler: ascii4(b, off + 4).replace(/\u0000/g, "").trim() || null,
        flags: u32le(b, off + 8),
        priority: u16le(b, off + 12),
        language: u16le(b, off + 14),
        initial_frames: u32le(b, off + 16),
        scale,
        rate,
        start: u32le(b, off + 28),
        length,
        suggested_buffer_size: u32le(b, off + 36),
        quality: u32le(b, off + 40),
        sample_size: u32le(b, off + 44),
        ...(rate && scale ? { duration_seconds: (length * scale) / rate } : {}),
    };
}

/** Parses FLAC metablocks: STREAMINFO, Vorbis Comment, PICTURE. */
export function parseFlac(b, report, maxTextBytes) {
    report.detections.metadata_systems.push("flac_metablocks");

    const tagLength = id3v2TagLength(b);
    if (tagLength) processId3v2(b, report, maxTextBytes);

    const blocks = parseFlacMetaBlocks(b, tagLength + 4);
    report.tags.raw.flac = { blocks: [] };

    for (const blk of blocks) {
        const blockEntry = {
            type: blk.typeName,
            raw_type: blk.type,
            length: blk.length,
            offset: blk.offset,
            is_last: blk.isLast,
        };
        report.tags.raw.flac.blocks.push(blockEntry);

        if (blk.typeName === "VORBIS_COMMENT") {
            pushUnique(report.detections.metadata_systems, "vorbis_comments");
            const vc = parseVorbisComment(blk.data, maxTextBytes);
            blockEntry.parsed = vc;
            report.tags.raw.vorbis_comments = vc;
            mapVorbisCommon(report, vc);
            recordElevenLabsMetadata(report, "flac:VORBIS_COMMENT", vc);
            addVorbisPictureEmbeds(report, "flac:VORBIS_COMMENT", vc);
        } else if (blk.typeName === "PICTURE") {
            const pic = parseFlacPicture(blk.data, maxTextBytes);
            blockEntry.parsed = pic;
            const embedded = addEmbedded(report, "flac:PICTURE", pic.mime || null, pic.dataLength, pic.description || null, null);
            if (pic.image_metadata) embedded.metadata = pic.image_metadata;
            recordElevenLabsMetadata(report, "flac:PICTURE", pic);
        } else if (blk.typeName === "STREAMINFO") {
            blockEntry.parsed = parseFlacStreamInfo(blk.data);
        } else if (blk.typeName === "APPLICATION") {
            const payload = blk.data.slice(4);
            blockEntry.parsed = {
                application_id: safeUtf8(blk.data.slice(0, Math.min(4, blk.data.length))) || null,
                payload_length: payload.length,
                ...decodeBinaryPayload(payload, "payload"),
            };
        } else if (blk.typeName === "SEEKTABLE") {
            blockEntry.parsed = { seekpoint_count: Math.floor(blk.data.length / 18) };
        } else if (blk.typeName === "CUESHEET") {
            blockEntry.parsed = {
                media_catalog_number: decodeLatin1Trim(blk.data.slice(0, Math.min(128, blk.data.length))) || null,
            };
        }
    }
}

/** Parses OGG/Opus Vorbis comments. */
export function parseOgg(b, report) {
    pushUnique(report.detections.metadata_systems, "ogg_opus_tags");

    let tags = null, stream = null, isOpus = false;
    const headers = readOggHeaders(b);
    if (headers) {
        isOpus = headers.codec === "Opus";
        tags = parseVorbisComment(headers.comment);
        stream = parseOggStream(b, headers);
        setCommonDuration(report, stream?.duration_seconds);
    } else {
        // Damaged or partial page structure: look for the comment header directly
        const scanEnd = Math.min(b.length, 1024 * 1024);
        const opusTagsIdx = indexOfAscii(b, "OpusTags", 0, scanEnd);
        isOpus = opusTagsIdx >= 0;
        if (isOpus) {
            tags = parseVorbisComment(b.slice(opusTagsIdx + 8, scanEnd));
        } else {
            const vorbisIdx = indexOfAscii(b, "\x03vorbis", 0, scanEnd);
            if (vorbisIdx >= 0) tags = parseVorbisComment(b.slice(vorbisIdx + 7, scanEnd));
        }
    }
    if (isOpus) report.artifact.container.type = "opus";

    report.tags.raw.ogg = {
        has_opustags: isOpus,
        has_vorbis_comment: !!tags,
        stream,
    };

    if (tags) {
        pushUnique(report.detections.metadata_systems, "vorbis_comments");
        report.tags.raw.vorbis_comments = tags;
        mapVorbisCommon(report, tags);
        recordElevenLabsMetadata(report, "ogg:VORBIS_COMMENT", tags);
        addVorbisPictureEmbeds(report, "ogg:VORBIS_COMMENT", tags);
    }
}

/** Returns true when the bytes start with an ASCII marker. */
function startsWithAscii(bytes, marker) {
    return indexOfAscii(bytes, marker, 0, marker.length) === 0;
}

/** Joins byte ranges into one array. */
function concatBytes(parts) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let off = 0;
    for (const part of parts) {
        out.set(part, off);
        off += part.length;
    }
    return out;
}

/**
 * Reassembles Ogg header packets from their pages until an audio comment header is found.
 * Packets such as embedded cover art routinely span pages, with page headers in between.
 */
function readOggHeaders(b) {
    const streams = new Map();
    let off = 0, unfinished = 0;
    while (off + 27 <= b.length && ascii4(b, off) === "OggS" && b[off + 4] === 0) {
        const segments = b[off + 26];
        const serial = u32le(b, off + 14);
        if (!streams.has(serial)) {
            streams.set(serial, { packets: [], parts: [] });
            unfinished++;
        }
        const stream = streams.get(serial);
        const wanted = stream.packets.length < 3;
        // Without the continuation flag, a pending partial packet was never finished
        if (!(b[off + 5] & 0x01)) stream.parts = [];

        let pos = off + 27 + segments;
        let packetStart = pos;
        for (let i = 0; i < segments; i++) {
            const length = b[off + 27 + i];
            pos += length;
            if (pos > b.length) return null;
            if (!wanted || length === 255) continue;

            const packet = concatBytes([...stream.parts, b.subarray(packetStart, pos)]);
            stream.parts = [];
            packetStart = pos;
            stream.packets.push(packet);
            const comment = oggCommentHeader(stream.packets[0], packet);
            if (comment) return { ...comment, identification: stream.packets[0], serial };
        }
        if (wanted && pos > packetStart) stream.parts.push(b.subarray(packetStart, pos));
        if (wanted && stream.packets.length >= 3) unfinished--;
        if (!unfinished) return null;
        off = pos;
    }
    return null;
}

/** Returns the codec and Vorbis Comment body when a packet is an audio comment header. */
function oggCommentHeader(identification, packet) {
    if (startsWithAscii(packet, "OpusTags")) return { codec: "Opus", comment: packet.subarray(8) };
    if (startsWithAscii(packet, "\x03vorbis")) return { codec: "Vorbis", comment: packet.subarray(7) };
    if (startsWithAscii(identification, "\x7fFLAC") && (packet[0] & 0x7f) === 4)
        return { codec: "FLAC", comment: packet.subarray(4) };
    return null;
}

/** Parses the identification header of an Ogg audio stream and works out its duration. */
function parseOggStream(b, { codec, identification, serial }) {
    let stream = null, rate = 0, skip = 0;
    if (codec === "Opus" && startsWithAscii(identification, "OpusHead") && identification.length >= 19) {
        // Opus granule positions always count 48 kHz samples, whatever the input rate was
        rate = 48000;
        skip = u16le(identification, 10);
        stream = {
            codec,
            version: identification[8],
            channels: identification[9],
            pre_skip: skip,
            input_sample_rate: u32le(identification, 12),
            output_gain_db: s16le(identification, 16) / 256,
        };
    } else if (codec === "Vorbis" && startsWithAscii(identification, "\x01vorbis") && identification.length >= 28) {
        rate = u32le(identification, 12);
        stream = {
            codec,
            version: u32le(identification, 7),
            channels: identification[11],
            sample_rate: rate,
            nominal_bitrate: s32Value(u32le(identification, 20)),
        };
    } else if (codec === "FLAC") {
        const info = parseFlacStreamInfo(identification.slice(17));
        rate = info.sample_rate || 0;
        stream = { codec, ...info };
    }
    if (!stream) return null;

    const lastGranule = readLastOggGranule(b, serial);
    if (rate && lastGranule > skip) stream.duration_seconds = (lastGranule - skip) / rate;
    return stream;
}

/** Reads the final granule position of a stream from the last 128 KB of the file. */
function readLastOggGranule(b, serial) {
    for (let i = b.length - 27; i >= Math.max(0, b.length - 131072); i--) {
        if (b[i] !== 0x4f || ascii4(b, i) !== "OggS" || b[i + 4] !== 0 || u32le(b, i + 14) !== serial) continue;
        const granule = u64le(b, i + 6);
        // All bits set means that no packet finishes on this page
        if (granule !== 0xffffffffffffffffn) return Number(granule);
    }
    return 0;
}

/** Best-effort top-level atom scan for MP4/M4A. */
export function parseMp4BestEffort(b, report) {
    report.detections.metadata_systems.push("mp4_atoms");
    const atomState = { count: 0, flat: [] };
    const atoms = parseMp4Atoms(b, 0, b.length, [], 0, atomState);
    const keyTable = parseMp4KeyTable(b, atoms);
    const ilstItems = parseMp4IlstItems(b, atoms, keyTable);
    const udtaItems = parseMp4UdtaTextItems(b, atoms);
    const payloads = parseMp4MetadataPayloads(b, atomState.flat);
    const technical = parseMp4TechnicalMetadata(b, atoms, atomState.flat);
    const forensic = parseMp4ForensicMetadata(b, atomState.flat, technical, ilstItems, udtaItems, payloads);

    if (ilstItems.length) pushUnique(report.detections.metadata_systems, "mp4_ilst");
    if (udtaItems.length) pushUnique(report.detections.metadata_systems, "mp4_udta");
    if (keyTable.length) pushUnique(report.detections.metadata_systems, "mp4_keys");
    if (payloads.length) pushUnique(report.detections.metadata_systems, "mp4_payloads");
    if (technical) pushUnique(report.detections.metadata_systems, "mp4_technical");
    if (forensic) addMediaForensics(report, "mp4", forensic);

    report.tags.raw.mp4 = {
        technical,
        top_level_atoms: atomState.flat.filter((a) => a.depth === 0).slice(0, 200),
        keys: keyTable,
        ilst_items: ilstItems,
        udta_items: udtaItems,
        metadata_payloads: payloads,
        hints: {
            hasMoov: atomState.flat.some((a) => a.type === "moov"),
            hasUdta: atomState.flat.some((a) => a.type === "udta"),
            hasMeta: atomState.flat.some((a) => a.type === "meta"),
            hasIlst: atomState.flat.some((a) => a.type === "ilst"),
        },
    };

    if (technical?.movie?.duration_seconds !== undefined)
        report.tags.common.duration = report.tags.common.duration || `${technical.movie.duration_seconds.toFixed(3)} s`;
    const audioTrack = technical?.tracks?.find((track) => track.handler_type === "soun" || track.sample_description?.audio_format);
    if (audioTrack?.media?.language)
        report.tags.common.language = report.tags.common.language || audioTrack.media.language;

    for (const item of [...ilstItems, ...udtaItems]) {
        const field = MP4_TO_COMMON[item.key];
        if (item.location) report.tags.common.location = report.tags.common.location || item.location.coordinates;
        else if (field && item.value) report.tags.common[field] = report.tags.common[field] || item.value;
        const sourceType = item.source_type || "ilst";
        recordElevenLabsMetadata(report, `mp4:${sourceType}:${item.key}`, item);
        if (sourceType === "ilst" && (item.atom_type === "covr" || item.key === "covr")) {
            for (const value of item.values || []) {
                const contentType = mp4DataContentType(value.data_type);
                if (contentType) {
                    const embedded = addEmbedded(report, `mp4:ilst:${item.key}`, contentType, value.data_length, "Cover art", null);
                    if (value.embedded_metadata) embedded.metadata = value.embedded_metadata;
                }
            }
        }
    }

    for (const payload of payloads) {
        recordElevenLabsMetadata(report, `mp4:${payload.path}`, payload);
        if (payload.object_jumbf || payload.content_type === C2PA_CONTENT_TYPE) {
            recordC2paCarrier(report, {
                source: `mp4:${payload.path}`,
                content_type: payload.content_type || null,
                filename: null,
                description: payload.type,
                byte_length: payload.byte_length,
            }, payload.object_jumbf);
        }
    }
}

/** Best-effort AIFF/AIFC chunk scanning for text chunks, COMM and ID3. */
export function parseAiffBestEffort(b, report, maxTextBytes) {
    report.detections.metadata_systems.push("aiff_chunks");
    let off = 12;
    const chunks = [];
    while (off + 8 <= b.length && chunks.length < 2000) {
        const id = ascii4(b, off);
        const size = u32be(b, off + 4);
        const dataOff = off + 8;
        const chunkEntry = {
            id,
            size,
            offset: off,
        };
        chunks.push(chunkEntry);

        if (["NAME", "AUTH", "ANNO", "(c) "].includes(id)) {
            const txt = safeUtf8(b.slice(dataOff, dataOff + Math.min(size, maxTextBytes)));
            const decoded = decodeEncodedTextValue(txt);
            const parsed = parseJsonMetadataValue(txt);
            if (!report.tags.raw.aiff) report.tags.raw.aiff = { chunks: [] };
            chunkEntry.value = txt;
            if (parsed !== null) chunkEntry.value_json = parsed;
            if (decoded) chunkEntry.value_decoded = decoded;
            chunkEntry.truncated = size > maxTextBytes;
            const parsedChunk = {
                id,
                value: txt,
                ...(parsed !== null ? { value_json: parsed } : {}),
                ...(decoded ? { value_decoded: decoded } : {}),
                truncated: size > maxTextBytes,
            };
            report.tags.raw.aiff.chunks.push(parsedChunk);
            recordElevenLabsMetadata(report, `aiff:${id}`, parsedChunk);
        }

        if (id === "ID3 ") {
            processId3v2(b.subarray(dataOff, dataOff + size), report, maxTextBytes);
        } else if (id === "COMM" && size >= 18 && dataOff + 18 <= b.length) {
            if (!report.tags.raw.aiff) report.tags.raw.aiff = { chunks: [] };
            report.tags.raw.aiff.format = parseAiffFormat(b, dataOff, size);
            setCommonDuration(report, report.tags.raw.aiff.format.duration_seconds);
        }

        off = dataOff + size + (size % 2);
    }

    if (!report.tags.raw.aiff) report.tags.raw.aiff = {};
    report.tags.raw.aiff.chunk_index = chunks.slice(0, 500);

    for (const chunk of report.tags.raw.aiff.chunks || []) {
        const field = AIFF_TO_COMMON[chunk.id];
        const value = chunk.value.replace(/\u0000/g, "").trim();
        if (value) report.tags.common[field] = report.tags.common[field] || value;
    }
}

/** Parses the AIFF/AIFC COMM chunk. */
function parseAiffFormat(b, off, size) {
    const sampleFrames = u32be(b, off + 2);
    const sampleRate = extended80(b, off + 8);
    return {
        channels: u16be(b, off),
        sample_rate: sampleRate,
        bits_per_sample: u16be(b, off + 6),
        sample_frames: sampleFrames,
        // Only AIFC has the compression type field
        compression_type: ascii4(b, 8) === "AIFC" && size >= 22 ? ascii4(b, off + 18) || null : null,
        ...(sampleRate ? { duration_seconds: sampleFrames / sampleRate } : {}),
    };
}

/** Decodes a big-endian 80-bit extended float, returning null unless it is positive and finite. */
function extended80(b, off) {
    const exponent = (u16be(b, off) & 0x7fff) - 16383;
    const value = u32be(b, off + 2) * 2 ** (exponent - 31) + u32be(b, off + 6) * 2 ** (exponent - 63);
    return Number.isFinite(value) && value > 0 ? value : null;
}

const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const AAC_PROFILES = ["Main", "LC", "SSR", "LTP"];
const AAC_CHANNELS = ["defined in AOT", "mono", "stereo", "3.0", "4.0", "5.0", "5.1", "7.1"];
const AAC_OBJECT_TYPE_NAMES = {
    1: "AAC Main",
    2: "AAC LC",
    3: "AAC SSR",
    4: "AAC LTP",
    5: "SBR",
    29: "PS",
};

/** Parses AAC ADTS frame header for audio parameters. */
export function parseAacAdts(b, report, maxTextBytes = 1024 * 512) {
    report.detections.metadata_systems.push("adts_header");
    const tagLength = id3v2TagLength(b);
    if (tagLength) {
        processId3v2(b, report, maxTextBytes);
        b = b.subarray(tagLength);
    }
    if (b.length < 7) return;

    const id = (b[1] >> 3) & 0x01;
    const profile = (b[2] >> 6) & 0x03;
    const freqIdx = (b[2] >> 2) & 0x0f;
    const chanCfg = ((b[2] & 0x01) << 2) | ((b[3] >> 6) & 0x03);

    report.tags.raw.aac = {
        mpeg_version: id === 1 ? "MPEG-2" : "MPEG-4",
        profile: AAC_PROFILES[profile] || `Profile ${profile}`,
        sample_rate: AAC_SAMPLE_RATES[freqIdx] || null,
        sample_rate_index: freqIdx,
        channel_configuration: chanCfg,
        channel_description: AAC_CHANNELS[chanCfg] || null,
    };
}

const AC3_SAMPLE_RATES = [48000, 44100, 32000];
const AC3_BITRATES = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
const AC3_ACMODES = [
    "2.0 (Ch1+Ch2)", "1.0 (C)", "2.0 (L R)", "3.0 (L C R)",
    "2.1 (L R S)", "3.1 (L C R S)", "2.2 (L R SL SR)", "3.2 (L C R SL SR)",
];

/** Parses AC3 (Dolby Digital) bitstream info. */
export function parseAc3(b, report) {
    report.detections.metadata_systems.push("ac3_bsi");
    if (b.length < 8) return;

    const fscod = (b[4] >> 6) & 0x03;
    const frmsizecod = b[4] & 0x3f;
    const bsid = (b[5] >> 3) & 0x1f;
    const bsmod = b[5] & 0x07;
    const acmod = (b[6] >> 5) & 0x07;

    report.tags.raw.ac3 = {
        sample_rate: AC3_SAMPLE_RATES[fscod] || null,
        fscod,
        bitrate_kbps: AC3_BITRATES[frmsizecod >> 1] || null,
        frmsizecod, bsid, bsmod, acmod,
        channel_layout: AC3_ACMODES[acmod] || null,
    };
}

/** Parses WMA files (ASF container) for content description metadata. */
export function parseWmaAsf(b, report) {
    report.detections.metadata_systems.push("asf_header");
    if (b.length < 30) return;

    const headerSize = Number(u64le(b, 16));
    const numObjects = u32le(b, 24);
    const headerEnd = Math.min(b.length, headerSize);

    const objects = [];
    let off = 30;

    for (let i = 0; i < numObjects && off + 24 <= headerEnd; i++) {
        const guid4 = [b[off], b[off + 1], b[off + 2], b[off + 3]];
        const objSize = Number(u64le(b, off + 16));
        if (objSize < 24 || off + objSize > headerEnd) break;

        const dataOff = off + 24;
        const dataLen = objSize - 24;
        const objectEntry = {
            guid_prefix: guid4.map(x => x.toString(16).padStart(2, "0")).join(""),
            known_type: ASF_GUID_PREFIX_NAMES[guid4.map(x => x.toString(16).padStart(2, "0")).join("")] || null,
            size: objSize,
            offset: off,
            data_length: dataLen,
        };

        if (guid4[0] === 0x33 && guid4[1] === 0x26 && guid4[2] === 0xb2 && guid4[3] === 0x75 && dataLen >= 10) {
            const cd = parseAsfContentDescription(b, dataOff);
            pushUnique(report.detections.metadata_systems, "asf_content_desc");
            if (!report.tags.raw.asf) report.tags.raw.asf = {};
            report.tags.raw.asf.content_description = cd;
            mapCommon(report, cd, ASF_CD_TO_COMMON);
            recordElevenLabsMetadata(report, "asf:content_description", cd);
        }

        if (guid4[0] === 0x40 && guid4[1] === 0xa4 && guid4[2] === 0xd0 && guid4[3] === 0xd2 && dataLen >= 2) {
            const ext = parseAsfExtContentDescription(b, dataOff, dataOff + dataLen);
            pushUnique(report.detections.metadata_systems, "asf_ext_content_desc");
            if (!report.tags.raw.asf) report.tags.raw.asf = {};
            report.tags.raw.asf.extended_content = ext;

            const c = report.tags.common;
            for (const [idx, d] of ext.entries()) {
                const field = WMA_TO_COMMON[(d.name || "").toUpperCase()];
                if (field && d.value) c[field] = c[field] || d.value;
                recordElevenLabsMetadata(report, `asf:extended_content:${d.name || idx}`, d);
            }
        }

        if (guid4[0] === 0x8c && guid4[1] === 0xab && guid4[2] === 0xdc && guid4[3] === 0xa1 && dataLen >= 80) {
            pushUnique(report.detections.metadata_systems, "asf_file_properties");
            if (!report.tags.raw.asf) report.tags.raw.asf = {};
            report.tags.raw.asf.file_properties = parseAsfFileProperties(b, dataOff);
        }

        if (guid4[0] === 0xb7 && guid4[1] === 0xdc && guid4[2] === 0x07 && guid4[3] === 0x91 && dataLen >= 54) {
            pushUnique(report.detections.metadata_systems, "asf_stream_properties");
            if (!report.tags.raw.asf) report.tags.raw.asf = {};
            if (!report.tags.raw.asf.stream_properties) report.tags.raw.asf.stream_properties = [];
            report.tags.raw.asf.stream_properties.push(parseAsfStreamProperties(b, dataOff));
        }

        objects.push(objectEntry);
        off += objSize;
    }

    if (!report.tags.raw.asf) report.tags.raw.asf = {};
    report.tags.raw.asf.header_objects = objects;
}

/** Parses Matroska/WebM EBML metadata, tags, tracks and attachments. */
export function parseMatroskaWebm(b, report, maxTextBytes = 1024 * 512) {
    pushUnique(report.detections.metadata_systems, "ebml");
    const state = { count: 0, max: 5000 };
    const elements = parseEbmlElements(b, 0, b.length, 0, [], state);
    const ebmlHeader = findEbml(elements, 0x1a45dfa3);
    const segment = findEbml(elements, 0x18538067);
    const info = parseMatroskaInfo(b, firstEbmlChild(segment, 0x1549a966));
    const tracks = parseMatroskaTracks(b, firstEbmlChild(segment, 0x1654ae6b));
    const tags = parseMatroskaTags(b, firstEbmlChild(segment, 0x1254c367), maxTextBytes);
    const attachments = parseMatroskaAttachments(b, firstEbmlChild(segment, 0x1941a469), report);

    if (info) {
        pushUnique(report.detections.metadata_systems, "matroska_info");
        if (info.title) report.tags.common.title = report.tags.common.title || info.title;
        if (info.duration_seconds) report.tags.common.duration = report.tags.common.duration || `${info.duration_seconds.toFixed(3)} s`;
        recordElevenLabsMetadata(report, "matroska:Info", info);
    }
    if (tracks.length) pushUnique(report.detections.metadata_systems, "matroska_tracks");
    const audioTrack = tracks.find((track) => track.type_name === "audio" && (track.language_ietf || track.language));
    if (audioTrack) report.tags.common.language = report.tags.common.language || audioTrack.language_ietf || audioTrack.language;
    if (tags.length) {
        pushUnique(report.detections.metadata_systems, "matroska_tags");
        for (const tag of flattenMatroskaTags(tags)) {
            const field = VORBIS_TO_COMMON[(tag.name || "").toUpperCase()];
            if (field && tag.value) report.tags.common[field] = report.tags.common[field] || tag.value;
            recordElevenLabsMetadata(report, `matroska:Tag:${tag.name || "tag"}`, tag);
        }
    }
    if (attachments.length) pushUnique(report.detections.metadata_systems, "matroska_attachments");

    report.tags.raw.matroska = {
        ebml: parseMatroskaEbmlHeader(b, ebmlHeader),
        info,
        tracks,
        tags,
        attachments,
        element_index: flattenEbmlElements(elements).slice(0, 500),
        truncated: state.count >= state.max,
    };
}

/** Bitrates in kb/s by header index, keyed by MPEG version (1, or 2 for 2 and 2.5) and layer. */
const MPEG_BITRATES = {
    "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

const ID3_FRAME_DESCRIPTIONS = {
    TIT2: "Title/songname/content description", TPE1: "Lead performer(s)/Soloist(s)",
    TRCK: "Track number/Position in set", TALB: "Album/Movie/Show title",
    TDRC: "Recording time", TYER: "Year", TCON: "Content type",
    TPE2: "Band/orchestra/accompaniment", TLEN: "Length (ms)", TCOM: "Composer",
    COMM: "Comments", APIC: "Attached picture", GEOB: "General encapsulated object",
    TXXX: "User defined text information frame", UFID: "Unique file identifier", PRIV: "Private frame",
    USLT: "Unsynchronised lyrics/text transcription", POPM: "Popularimeter",
    TT2: "Title/songname/content description", TP1: "Lead performer(s)/Soloist(s)",
    TRK: "Track number/Position in set", TAL: "Album/Movie/Show title",
    TYE: "Year", TCO: "Content type", TP2: "Band/orchestra/accompaniment",
    TCM: "Composer", COM: "Comments", PIC: "Attached picture", GEO: "General encapsulated object",
    TXX: "User defined text information frame", UFI: "Unique file identifier",
    ULT: "Unsynchronised lyrics/text transcription", POP: "Popularimeter",
};

const ID3_URL_FRAME_DESCRIPTIONS = {
    WCOM: "Commercial information", WCOP: "Copyright/legal information",
    WOAF: "Official audio file webpage", WOAR: "Official artist/performer webpage",
    WOAS: "Official audio source webpage", WORS: "Official internet radio station homepage",
    WPAY: "Payment", WPUB: "Publishers official webpage",
    WAF: "Official audio file webpage", WAR: "Official artist/performer webpage",
    WAS: "Official audio source webpage", WPB: "Publishers official webpage",
};
const ID3_ENCODING_NAMES = ["ISO-8859-1", "UTF-16", "UTF-16BE", "UTF-8"];
const ID3_PICTURE_TYPES = [
    "Other", "32x32 pixels file icon", "Other file icon", "Cover (front)", "Cover (back)",
    "Leaflet page", "Media", "Lead artist/performer/soloist", "Artist/performer",
    "Conductor", "Band/Orchestra", "Composer", "Lyricist/text writer", "Recording location",
    "During recording", "During performance", "Movie/video screen capture",
    "A bright coloured fish", "Illustration", "Band/artist logotype", "Publisher/studio logotype",
];

const ID3_TO_COMMON = {
    TIT2: "title", TPE1: "artist", TALB: "album", TDRC: "date", TYER: "date",
    TRCK: "track", TCON: "genre", COMM: "comment", TCOM: "composer", TCOP: "copyright", TLAN: "language",
    TT2: "title", TP1: "artist", TAL: "album", TYE: "date",
    TRK: "track", TCO: "genre", COM: "comment", TCM: "composer", TCR: "copyright", TLA: "language",
};
const VORBIS_TO_COMMON = {
    TITLE: "title", ARTIST: "artist", ALBUM: "album", DATE: "date",
    TRACKNUMBER: "track", GENRE: "genre", COMMENT: "comment", COMPOSER: "composer", LANGUAGE: "language",
};
const APE_TO_COMMON = {
    TITLE: "title", ARTIST: "artist", ALBUM: "album", YEAR: "date", TRACK: "track",
    GENRE: "genre", COMMENT: "comment", COMPOSER: "composer", COPYRIGHT: "copyright", LANGUAGE: "language",
};
const IMAGE_FORMAT_MIME = { JPEG: "image/jpeg", PNG: "image/png", GIF: "image/gif", WebP: "image/webp" };
const WMA_TO_COMMON = {
    "WM/ALBUMTITLE": "album", "WM/GENRE": "genre", "WM/YEAR": "date",
    "WM/TRACKNUMBER": "track", "WM/COMPOSER": "composer", "WM/LANGUAGE": "language",
};
const ID3V1_TO_COMMON = { title: "title", artist: "artist", album: "album", year: "date", comment: "comment", genre: "genre", track: "track" };
const AIFF_TO_COMMON = { NAME: "title", AUTH: "artist", ANNO: "comment", "(c) ": "copyright" };
const RIFF_TO_COMMON = {
    INAM: "title", IART: "artist", IPRD: "album", ICMT: "comment", IGNR: "genre", ICRD: "date",
    ICOP: "copyright", ITRK: "track", ISFT: "software",
};
const WAVE_CODECS = {
    0x0001: "PCM", 0x0002: "Microsoft ADPCM", 0x0003: "IEEE float", 0x0006: "A-law", 0x0007: "mu-law",
    0x0011: "IMA ADPCM", 0x0031: "GSM 6.10", 0x0050: "MPEG Layer I/II", 0x0055: "MP3", 0x00ff: "AAC",
    0x0161: "WMA v2", 0x2000: "AC-3",
};
const ASF_CD_TO_COMMON = { title: "title", author: "artist", copyright: "copyright", description: "comment" };
const MP4_TO_COMMON = {
    "\xa9nam": "title", "\xa9ART": "artist", "\xa9alb": "album", "\xa9day": "date",
    trkn: "track", "\xa9gen": "genre", gnre: "genre", "\xa9cmt": "comment",
    "\xa9wrt": "composer", "\xa9cpy": "copyright", "\xa9too": "software", "\xa9xyz": "location",
    "com.apple.quicktime.title": "title",
    "com.apple.quicktime.artist": "artist",
    "com.apple.quicktime.description": "comment",
    "com.apple.quicktime.creationdate": "date",
    "com.apple.quicktime.software": "software",
    "com.apple.quicktime.make": "make",
    "com.apple.quicktime.model": "model",
    "com.apple.quicktime.location.ISO6709": "location",
};
const ASF_GUID_PREFIX_NAMES = {
    "3326b275": "Content Description Object",
    "40a4d0d2": "Extended Content Description Object",
    "8cabdca1": "File Properties Object",
    "b7dc0791": "Stream Properties Object",
    "d6e229dc": "Header Extension Object",
};
const ASF_STREAM_TYPE_GUID_PREFIXES = {
    "409e69f8": "Audio",
    "c0ef19bc": "Video",
    "59dacfc0": "Command",
    "9107dcb7": "JFIF Image",
    "e1e40822": "Degradable JPEG",
    "c70b9105": "File Transfer",
    "35907de3": "Binary",
};
const AVI_STREAM_TYPES = { vids: "Video", auds: "Audio", txts: "Text", mids: "MIDI" };
const MP4_CONTAINER_ATOMS = new Set([
    "moov", "trak", "mdia", "minf", "stbl", "edts", "udta", "ilst", "----",
]);
const MP4_AUDIO_SAMPLE_ENTRIES = new Set(["mp4a", "ac-3", "ec-3", "alac", "Opus", "fLaC", "samr", "sawb", "enca"]);
const MP4_VIDEO_SAMPLE_ENTRIES = new Set(["avc1", "avc3", "hvc1", "hev1", "mp4v", "vp09", "av01", "encv"]);
const MP4_HANDLER_NAMES = {
    soun: "Audio Track",
    vide: "Video Track",
    meta: "Metadata",
    mdir: "Metadata",
    text: "Text Track",
    sbtl: "Subtitle Track",
};
const MP4_VENDOR_NAMES = {
    appl: "Apple",
};
const MP4_DESCRIPTOR_NAMES = {
    0x03: "ES_Descriptor",
    0x04: "DecoderConfigDescriptor",
    0x05: "DecoderSpecificInfo",
};
const EBML_NAMES = {
    0x1a45dfa3: "EBML", 0x18538067: "Segment", 0x1549a966: "Info", 0x1654ae6b: "Tracks",
    0xae: "TrackEntry", 0xe0: "Video", 0xe1: "Audio", 0x1254c367: "Tags", 0x7373: "Tag",
    0x67c8: "SimpleTag", 0x1941a469: "Attachments", 0x61a7: "AttachedFile",
};
const EBML_MASTER_IDS = new Set([
    0x1a45dfa3, 0x18538067, 0x1549a966, 0x1654ae6b, 0xae, 0xe0, 0xe1,
    0x1254c367, 0x7373, 0x63c0, 0x67c8, 0x1941a469, 0x61a7,
]);
const MATROSKA_TRACK_TYPES = {
    1: "video", 2: "audio", 3: "complex", 0x10: "logo", 0x11: "subtitle",
    0x12: "buttons", 0x20: "control", 0x21: "metadata",
};
const TIFF_TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
const EXIF_IFD0_TAGS = {
    0x010e: "image_description",
    0x010f: "make",
    0x0110: "model",
    0x0112: "orientation",
    0x0131: "software",
    0x0132: "date_time",
    0x013b: "artist",
    0x8298: "copyright",
};
const EXIF_SUBIFD_TAGS = {
    0x829a: "exposure_time",
    0x829d: "f_number",
    0x8827: "iso_speed",
    0x9003: "date_time_original",
    0x9004: "date_time_digitized",
    0x9010: "offset_time",
    0x9011: "offset_time_original",
    0x920a: "focal_length",
    0xa002: "pixel_x_dimension",
    0xa003: "pixel_y_dimension",
};
const EXIF_GPS_TAGS = {
    0x0001: "latitude_ref",
    0x0003: "longitude_ref",
    0x0005: "altitude_ref",
    0x0007: "time_stamp",
    0x001d: "date_stamp",
};
const JUMBF_BOX_TYPE_NAMES = {
    jumb: "JUMBF superbox",
    jumd: "JUMBF description",
    json: "JSON payload",
    cbor: "CBOR payload",
    "xml ": "XML payload",
    xml_: "XML payload",
    c2sh: "C2PA salted hash",
};
const JUMBF_CONTENT_TYPE_NAMES = {
    c2pa: "C2PA manifest store",
    c2ma: "C2PA manifest",
    c2as: "C2PA assertion store",
    c2cl: "C2PA claim",
    c2cs: "C2PA signature",
    cbor: "CBOR assertion",
    json: "JSON assertion",
};
const C2PA_CONTENT_TYPE = "application/c2pa";
/** Extended type of the ISO BMFF uuid box that carries a C2PA manifest store. */
const C2PA_BMFF_UUID = "d8fec3d61b0e483c92975828877ec481";
const COSE_HEADER_LABELS = {
    "1": "alg",
    "2": "crit",
    "3": "content_type",
    "4": "kid",
    "5": "iv",
    "6": "partial_iv",
    "32": "x5bag",
    "33": "x5chain",
    "34": "x5t",
    "35": "x5u",
};
const COSE_ALGORITHMS = {
    "-7": "ES256",
    "-35": "ES384",
    "-36": "ES512",
    "-37": "PS256",
    "-38": "PS384",
    "-39": "PS512",
    "-257": "RS256",
    "-258": "RS384",
    "-259": "RS512",
};

/** Maps source object fields to the common tags layer via a mapping table. */
function mapCommon(report, source, mapping) {
    const c = report.tags.common;
    for (const [sk, ck] of Object.entries(mapping))
        c[ck] = c[ck] || source[sk] || null;
}

/** Maps an ID3v2 frame value to the common tags layer. */
function mapCommonId3(report, frameId, text) {
    const field = ID3_TO_COMMON[frameId];
    if (field) report.tags.common[field] = report.tags.common[field] || text || null;
}

/** Decodes an ID3v2 COMM (Comments) frame. */
function decodeCommFrame(data) {
    if (!data || data.length < 5) return null;
    const enc = data[0];
    const language = String.fromCharCode(data[1], data[2], data[3]);
    const { valueBytes: descBytes, next } = readNullTerminated(data, 4, enc);
    const short_description = decodeText(descBytes, enc).replace(/\u0000/g, "").trim() || null;
    const text = decodeText(data.slice(next), enc).replace(/\u0000/g, "").trim() || null;
    const encoded = decodeEncodedTextValue(text);
    const parsed = parseJsonMetadataValue(text);
    return {
        language,
        short_description,
        ...decodedTextField(short_description, "short_description_decoded"),
        text,
        ...(parsed !== null ? { text_json: parsed } : {}),
        ...(encoded ? { text_decoded: encoded } : {}),
    };
}

/** Normalizes TLEN to integer milliseconds. */
function normalizeTlen(s) {
    if (!s) return null;
    if (/^\s*\d+\s*$/.test(s)) return parseInt(s.trim(), 10);
    const f = Number(s);
    if (Number.isFinite(f) && f > 0 && f < 100000) return Math.round(f * 1000);
    return null;
}

/** Parses the ID3v2 tag header and frames. */
function parseId3v2(mp3) {
    if (mp3.length < 10 || mp3[0] !== 0x49 || mp3[1] !== 0x44 || mp3[2] !== 0x33) return null;

    const major = mp3[3], minor = mp3[4], flags = mp3[5];
    const tagSize = synchsafeToInt(mp3[6], mp3[7], mp3[8], mp3[9]);
    const header = { version: `${major}.${minor}`, flags, tag_size: tagSize };
    // The tag size excludes the footer, so the frames still run to the end of it
    if (major === 4 && (flags & 0x10)) header.footer_present = true;

    // Before v2.4 unsynchronisation covers the whole tag; from v2.4 it is applied per frame
    const unsynchronised = (flags & 0x80) !== 0;
    mp3 = mp3.subarray(10, 10 + tagSize);
    if (unsynchronised && major < 4) mp3 = removeUnsynchronisation(mp3);
    let offset = 0;
    const end = mp3.length;

    const frames = [];
    if (major === 2) {
        while (offset + 6 <= end) {
            const id = String.fromCharCode(mp3[offset], mp3[offset + 1], mp3[offset + 2]);
            if (!/^[A-Z0-9]{3}$/.test(id)) break;
            const size = (mp3[offset + 3] << 16) | (mp3[offset + 4] << 8) | mp3[offset + 5];
            offset += 6;
            if (offset + size > end) break;
            if (size) frames.push({ id, size, data: mp3.slice(offset, offset + size) });
            offset += size;
        }
        return { header, frames };
    }

    if ((major === 3 || major === 4) && (flags & 0x40)) {
        const extendedHeader = parseId3ExtendedHeader(mp3, offset, end, major);
        if (extendedHeader) {
            header.extended_header = extendedHeader.header;
            offset = extendedHeader.next;
        } else {
            header.extended_header = { warning: "Extended header is truncated or invalid" };
            return { header, frames };
        }
    }

    while (offset + 10 <= end) {
        const id = String.fromCharCode(mp3[offset], mp3[offset + 1], mp3[offset + 2], mp3[offset + 3]);
        if (!/^[A-Z0-9]{4}$/.test(id)) break;
        const size = major === 4 ? readId3v24FrameSize(mp3, offset, end) : u32be(mp3, offset + 4);
        const formatFlags = mp3[offset + 9];
        offset += 10;
        if (offset + size > end) break;
        if (size) frames.push({ id, size, ...unpackId3Frame(mp3.slice(offset, offset + size), formatFlags, major, unsynchronised) });
        offset += size;
    }

    return { header, frames };
}

/** Reads an ID3v2.4 frame size, allowing for writers (such as old iTunes) that store a plain integer. */
function readId3v24FrameSize(b, offset, end) {
    const synchsafe = synchsafeToInt(b[offset + 4], b[offset + 5], b[offset + 6], b[offset + 7]);
    const plain = u32be(b, offset + 4);
    if (synchsafe === plain) return plain;
    // A synchsafe integer never has the top bit of a byte set
    if (plain & 0x80808080) return plain;
    const leadsToFrame = (size) => {
        const next = offset + 10 + size;
        return next === end || (next < end && (b[next] === 0 || /^[A-Z0-9]{4}$/.test(ascii4(b, next))));
    };
    return !leadsToFrame(synchsafe) && leadsToFrame(plain) ? plain : synchsafe;
}

/** Strips the optional fields that ID3v2.3/v2.4 format flags add in front of the frame data. */
function unpackId3Frame(data, flags, major, tagUnsynchronised) {
    const isV4 = major === 4;
    const grouped = (flags & (isV4 ? 0x40 : 0x20)) !== 0;
    const compressed = (flags & (isV4 ? 0x08 : 0x80)) !== 0;
    const encrypted = (flags & (isV4 ? 0x04 : 0x40)) !== 0;
    const hasLength = isV4 ? (flags & 0x01) !== 0 : compressed;

    let payload = data.slice((grouped ? 1 : 0) + (encrypted ? 1 : 0) + (hasLength ? 4 : 0));
    if (isV4 && (tagUnsynchronised || (flags & 0x02))) payload = removeUnsynchronisation(payload);
    const opaque = encrypted ? "encrypted" : compressed ? "compressed" : null;
    return { data: payload, ...(opaque ? { opaque } : {}) };
}

/** Parses and skips ID3v2.3/v2.4 extended headers. */
function parseId3ExtendedHeader(mp3, offset, end, major) {
    if (offset + 4 > end) return null;

    if (major === 4) {
        const size = synchsafeToInt(mp3[offset], mp3[offset + 1], mp3[offset + 2], mp3[offset + 3]);
        if (size < 4 || offset + size > end) return null;
        return {
            header: { size, size_includes_header: true },
            next: offset + size,
        };
    }

    const size = u32be(mp3, offset);
    const next = offset + 4 + size;
    if (size < 6 || next > end) return null;
    return {
        header: {
            size,
            size_includes_header: false,
            flags: offset + 6 <= end ? u16be(mp3, offset + 4) : null,
            padding_size: offset + 10 <= end ? u32be(mp3, offset + 6) : null,
        },
        next,
    };
}

/** Parses the 128-byte ID3v1 tag at the end of the file. */
function parseId3v1(b) {
    if (b.length < 128) return null;
    const off = b.length - 128;
    if (b[off] !== 0x54 || b[off + 1] !== 0x41 || b[off + 2] !== 0x47) return null;

    let track = null;
    if (b[off + 125] === 0x00 && b[off + 126] !== 0x00) track = String(b[off + 126]);

    const tag = {
        title: decodeLatin1Trim(b.slice(off + 3, off + 33)),
        artist: decodeLatin1Trim(b.slice(off + 33, off + 63)),
        album: decodeLatin1Trim(b.slice(off + 63, off + 93)),
        year: decodeLatin1Trim(b.slice(off + 93, off + 97)),
        comment: decodeLatin1Trim(b.slice(off + 97, off + 127)),
        track, genre: String(b[off + 127]),
    };
    for (const field of ["title", "artist", "album", "year", "comment"])
        Object.assign(tag, decodedTextField(tag[field], `${field}_decoded`));
    return tag;
}

/** Decodes an ID3v2 TXXX (user-defined text) frame. */
function decodeTxxx(data) {
    if (!data || data.length < 2) return null;
    const enc = data[0];
    const { valueBytes: descBytes, next } = readNullTerminated(data, 1, enc);
    const desc = decodeText(descBytes, enc).replace(/\u0000/g, "").trim();
    const val = joinNullSeparated(decodeText(data.slice(next), enc));
    const result = { description: desc || null, value: val || null };
    Object.assign(result, decodedTextField(desc, "description_decoded"));
    const parsed = parseJsonMetadataValue(val);
    if (parsed !== null) result.value_json = parsed;
    const encoded = decodeEncodedTextValue(val);
    if (encoded) result.value_decoded = encoded;
    return result;
}

/** Decodes ID3v2 owner-identifier frames such as PRIV and UFID. */
function decodeOwnerPayload(data, prefix, lengthKey) {
    if (!data || data.length < 1) return null;
    const owner = readNullTerminated(data, 0, 0);
    const payload = data.slice(Math.min(owner.next, data.length));
    return {
        owner_identifier: decodeLatin1Trim(owner.valueBytes) || null,
        [lengthKey]: payload.length,
        ...decodeBinaryPayload(payload, prefix),
    };
}

/** Decodes an ID3v2 WXXX (user-defined URL link) frame. */
function decodeWxxxFrame(data) {
    if (!data || data.length < 2) return null;
    const enc = data[0];
    const { valueBytes: descBytes, next } = readNullTerminated(data, 1, enc);
    const description = decodeText(descBytes, enc).replace(/\u0000/g, "").trim() || null;
    const url = decodeLatin1Trim(data.slice(next)) || null;
    return {
        text_encoding: ID3_ENCODING_NAMES[enc] || `encoding_${enc}`,
        description,
        ...decodedTextField(description, "description_decoded"),
        url,
        ...decodedTextField(url, "url_decoded"),
    };
}

/** Decodes a standard ID3v2 URL link frame. */
function decodeUrlFrame(frameId, data) {
    const url = decodeLatin1Trim(data) || null;
    return {
        frame_id: frameId,
        description: ID3_URL_FRAME_DESCRIPTIONS[frameId] || ID3_FRAME_DESCRIPTIONS[frameId] || null,
        url,
        ...decodedTextField(url, "url_decoded"),
    };
}

/** Decodes an ID3v2 APIC (attached picture) frame without retaining image bytes. */
function decodeApicFrame(data) {
    if (!data || data.length < 4) return null;
    const enc = data[0];
    let off = 1;
    const mime = readNullTerminated(data, off, 0);
    const mimeType = decodeLatin1Trim(mime.valueBytes) || null;
    off = Math.min(mime.next, data.length);
    const pictureType = off < data.length ? data[off] : null;
    off += pictureType === null ? 0 : 1;
    const desc = readNullTerminated(data, off, enc);
    const description = decodeText(desc.valueBytes, enc).replace(/\u0000/g, "").trim() || null;
    off = Math.min(desc.next, data.length);
    const imageBytes = data.slice(off);
    const imageMetadata = decodeImageMetadata(imageBytes, mimeType);

    return {
        text_encoding: ID3_ENCODING_NAMES[enc] || `encoding_${enc}`,
        mime_type: mimeType,
        picture_type: pictureType,
        picture_type_name: ID3_PICTURE_TYPES[pictureType] || null,
        description,
        ...decodedTextField(description, "description_decoded"),
        image_length: imageBytes.length,
        ...(imageMetadata ? { image_metadata: imageMetadata } : {}),
    };
}

/** Decodes the ID3v2.2 PIC attached-picture frame layout. */
function decodePicFrame(data) {
    if (!data || data.length < 5) return null;
    const enc = data[0];
    const imageFormat = decodeLatin1Trim(data.slice(1, 4)).toUpperCase() || null;
    const pictureType = data[4];
    const desc = readNullTerminated(data, 5, enc);
    const description = decodeText(desc.valueBytes, enc).replace(/\u0000/g, "").trim() || null;
    const imageStart = Math.min(desc.next, data.length);
    const imageBytes = data.slice(imageStart);
    const mimeType = id3v22ImageMime(imageFormat);
    const imageMetadata = decodeImageMetadata(imageBytes, mimeType);

    return {
        text_encoding: ID3_ENCODING_NAMES[enc] || `encoding_${enc}`,
        image_format: imageFormat,
        mime_type: mimeType,
        picture_type: pictureType,
        picture_type_name: ID3_PICTURE_TYPES[pictureType] || null,
        description,
        ...decodedTextField(description, "description_decoded"),
        image_length: imageBytes.length,
        ...(imageMetadata ? { image_metadata: imageMetadata } : {}),
    };
}

/** Maps ID3v2.2 three-character image formats to MIME types. */
function id3v22ImageMime(format) {
    if (!format) return null;
    if (format === "JPG" || format === "JPEG") return "image/jpeg";
    if (format === "PNG") return "image/png";
    return `image/${format.toLowerCase()}`;
}

/** Decodes an ID3v2 USLT lyrics/transcription frame. */
function decodeUsltFrame(data, maxTextBytes) {
    if (!data || data.length < 4) return null;
    const enc = data[0];
    const language = String.fromCharCode(data[1], data[2], data[3]);
    const desc = readNullTerminated(data, 4, enc);
    const textBytes = data.slice(Math.min(desc.next, data.length));
    const limitedTextBytes = textBytes.slice(0, Math.min(textBytes.length, maxTextBytes));
    const text = decodeText(limitedTextBytes, enc).replace(/\u0000/g, "").trim() || null;
    const description = decodeText(desc.valueBytes, enc).replace(/\u0000/g, "").trim() || null;

    const encoded = decodeEncodedTextValue(text);
    const parsed = parseJsonMetadataValue(text);
    return {
        text_encoding: ID3_ENCODING_NAMES[enc] || `encoding_${enc}`,
        language,
        description,
        ...decodedTextField(description, "description_decoded"),
        text,
        ...(parsed !== null ? { text_json: parsed } : {}),
        ...(encoded ? { text_decoded: encoded } : {}),
        text_bytes: textBytes.length,
        text_truncated: textBytes.length > maxTextBytes,
    };
}

/** Decodes an ID3v2 POPM (popularimeter) frame. */
function decodePopmFrame(data) {
    if (!data || data.length < 2) return null;
    const email = readNullTerminated(data, 0, 0);
    const ratingOff = Math.min(email.next, data.length);
    const rating = ratingOff < data.length ? data[ratingOff] : null;
    const counterBytes = data.slice(Math.min(ratingOff + 1, data.length));
    // The counter may grow, but BigInt work on an arbitrarily long one is quadratic
    const oversized = counterBytes.length > 16;
    let counter = 0n;
    if (!oversized) for (const byte of counterBytes) counter = (counter << 8n) | BigInt(byte);

    return {
        email: decodeLatin1Trim(email.valueBytes) || null,
        rating,
        counter: counterBytes.length && !oversized ? counter.toString() : null,
        counter_bytes: counterBytes.length,
        ...(oversized ? { warning: "Counter is longer than 16 bytes; not decoded" } : {}),
    };
}

/** Adds ElevenLabs-specific parsed metadata to the metadata-source layer when detected. */
function recordElevenLabsMetadata(report, source, metadata) {
    if (!metadata) return;

    let haystack = "";
    try {
        haystack = JSON.stringify(metadata);
    } catch {
        haystack = String(metadata);
    }

    if (!/(elevenlabs|eleven labs)/i.test(haystack)) return;

    if (!report.metadata_sources) report.metadata_sources = {};
    if (!report.metadata_sources.elevenlabs)
        report.metadata_sources.elevenlabs = { present: false, entries: [] };
    report.metadata_sources.elevenlabs.present = true;
    report.metadata_sources.elevenlabs.entries.push({ source, metadata });

    if (!report.detections.metadata_sources) report.detections.metadata_sources = [];
    pushUnique(report.detections.metadata_sources, "elevenlabs");
}

/** Adds normalized forensic findings without mixing them into user metadata tags. */
function addMediaForensics(report, system, findings) {
    if (!findings) return;
    if (!report.forensic) report.forensic = { attribution_summary: { signals: [], limitations: [] } };
    if (!report.forensic.media) report.forensic.media = {};
    const { signals = [], limitations = [], ...mediaFindings } = findings;
    report.forensic.media[system] = mediaFindings;

    if (!report.detections.forensic_systems) report.detections.forensic_systems = [];
    pushUnique(report.detections.forensic_systems, `${system}_forensic`);

    for (const signal of signals)
        report.forensic.attribution_summary.signals.push(signal);
    for (const limitation of limitations)
        pushUnique(report.forensic.attribution_summary.limitations, limitation);
}

/** Produces text/JSON/hex views for binary ID3 fields. */
function decodeBinaryPayload(bytes, prefix) {
    const result = {
        [`${prefix}_hex_preview`]: bytesToHex(bytes.slice(0, 512)),
        [`${prefix}_truncated`]: bytes.length > 512,
    };
    const unwrapped = unwrapEncodedBytes(bytes);
    if (unwrapped && unwrapped.format !== "text") result[`${prefix}_unwrapped`] = unwrapped;

    const text = decodePrintableText(bytes);
    if (text !== null) {
        result[`${prefix}_text`] = text.length > 8192 ? `${text.slice(0, 8192)}...` : text;
        result[`${prefix}_text_truncated`] = text.length > 8192;

        const parsed = parseJsonMetadataValue(text);
        if (parsed !== null) result[`${prefix}_json`] = parsed;
        const encoded = decodeEncodedTextValue(text);
        if (encoded) result[`${prefix}_decoded`] = encoded;
    }

    return result;
}

const DECODE_LIMIT_WARNING = "Nested decoding limit reached; contents not decoded further";
const MAX_DECODE_NESTING = 32;
const decodeWork = { nesting: 0, remaining: 0 };

/**
 * Runs a decoder that can re-enter itself through other formats (text, CBOR, JUMBF).
 * Each payload may be decoded several ways, so without a shared allowance the work grows
 * exponentially with nesting. The allowance is set by the outermost payload's size.
 */
function withDecodeBudget(length, decode, onLimit) {
    if (decodeWork.nesting === 0) decodeWork.remaining = 8192 + length * 64;
    const cost = length + 32;
    if (decodeWork.nesting >= MAX_DECODE_NESTING || cost > decodeWork.remaining) return onLimit();
    decodeWork.remaining -= cost;
    decodeWork.nesting++;
    try {
        return decode();
    } finally {
        decodeWork.nesting--;
    }
}

/** Decodes text values that are themselves encoded as nested metadata wrappers. */
function decodeEncodedTextValue(text, depth = 0) {
    if (depth >= 8) return null;
    if (!text || typeof text !== "string") return null;
    const trimmed = text.trim();
    // Anything shorter can only be a short percent-encoded or data URL value, which cannot nest far
    if (trimmed.length < 16) return decodeWrappedText(trimmed, depth);
    return withDecodeBudget(trimmed.length, () => decodeWrappedText(trimmed, depth), () => ({ warning: DECODE_LIMIT_WARNING }));
}

/** Tries each supported text encoding on a trimmed value. */
function decodeWrappedText(trimmed, depth) {
    const dataUrl = decodeDataUrl(trimmed);
    if (dataUrl) return summarizeEncodedBytes("data-url", dataUrl.bytes, depth, { media_type: dataUrl.media_type });

    const percentDecoded = decodePercentEncodedString(trimmed);
    if (percentDecoded && percentDecoded !== trimmed) {
        const nested = decodeTextPayload(percentDecoded, depth + 1);
        if (nested) {
            return {
                encoding: "percent",
                byte_length: percentDecoded.length,
                text: percentDecoded,
                decoded: nested,
                chain: [{ encoding: "percent", format: "text", byte_length: percentDecoded.length }, ...(nested.chain || [])],
            };
        }
    }

    if (trimmed.length < 16 || /\s/.test(trimmed)) return null;

    const hexBytes = decodeHexString(trimmed);
    if (hexBytes) {
        const decoded = summarizeEncodedBytes("hex", hexBytes, depth);
        if (decoded) return decoded;
    }

    const base64Bytes = decodeBase64String(trimmed);
    if (base64Bytes) {
        const decoded = summarizeEncodedBytes("base64", base64Bytes, depth);
        if (decoded) return decoded;
    }
    return null;
}

/** Returns a decoded sidecar field for string metadata when it contains a known wrapper. */
function decodedTextField(text, fieldName, depth = 0) {
    const decoded = decodeEncodedTextValue(text, depth);
    return decoded ? { [fieldName]: decoded } : {};
}

/** Summarizes decoded encoded bytes only when they contain meaningful nested metadata. */
function summarizeEncodedBytes(encoding, bytes, depth = 0, extra = {}) {
    const unwrapped = unwrapEncodedBytes(bytes, depth + 1);
    if (!unwrapped) return null;

    return {
        encoding,
        byte_length: bytes.length,
        ...extra,
        ...unwrapped,
        chain: [{ encoding, format: unwrapped.format, byte_length: bytes.length }, ...(unwrapped.chain || [])],
    };
}

/** Unwraps byte payloads into text, JSON, CBOR, JUMBF or known binary signatures. */
function unwrapEncodedBytes(bytes, depth = 0) {
    if (!bytes || depth >= 8) return null;

    if (looksLikeBoxSequence(bytes)) {
        const jumbf = parseJumbfContainer(bytes);
        if (jumbf?.boxes?.length) return { format: "jumbf", jumbf };
    }

    if (looksLikeCbor(bytes)) {
        const cbor = parseCborPayload(bytes);
        if (cbor.value !== undefined && cbor.trailing_bytes === 0)
            return { format: "cbor", cbor: cbor.value, bytes_read: cbor.bytes_read };
    }

    const decodedText = decodePrintableText(bytes);
    if (decodedText !== null) return decodeTextPayload(decodedText, depth + 1);

    const formatHint = detectBinaryFormat(bytes);
    if (formatHint) {
        return {
            format: formatHint,
            byte_length: bytes.length,
            hex_preview: bytesToHex(bytes.slice(0, 64)),
            truncated: bytes.length > 64,
        };
    }

    return null;
}

/** Interprets printable text and continues unwrapping if it contains another wrapper. */
function decodeTextPayload(text, depth) {
    const result = {
        format: "text",
        text,
    };
    const parsed = parseJsonValue(text);
    if (parsed !== null) {
        result.format = "json";
        result.json = unwrapJsonValue(parsed, depth + 1);
    }
    const nested = decodeEncodedTextValue(text, depth + 1);
    if (nested) result.decoded = nested;
    if (parsed !== null || nested) {
        result.chain = [
            { format: result.format, byte_length: text.length },
            ...(nested?.chain || []),
        ];
    }
    return result;
}

/** Recursively unwraps encoded string values inside parsed JSON metadata. */
function unwrapJsonValue(value, depth) {
    if (depth >= 8) return value;
    if (typeof value === "string") {
        const decoded = decodeEncodedTextValue(value, depth + 1);
        return decoded ? { value, value_decoded: decoded } : value;
    }
    if (Array.isArray(value)) return value.map((item) => unwrapJsonValue(item, depth + 1));
    if (value && typeof value === "object") {
        const result = {};
        for (const [key, child] of Object.entries(value))
            result[key] = unwrapJsonValue(child, depth + 1);
        return result;
    }
    return value;
}

/** Decodes a strict hexadecimal string. */
function decodeHexString(text) {
    if (text.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(text)) return null;
    const bytes = new Uint8Array(text.length / 2);
    for (let i = 0; i < bytes.length; i++)
        bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
    return bytes;
}

/** Decodes data URLs that carry inline metadata payloads. */
function decodeDataUrl(text) {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(text);
    if (!match) return null;
    const mediaType = match[1] || "text/plain";
    const isBase64 = !!match[2];
    const payload = match[3] || "";
    if (isBase64) {
        const bytes = decodeBase64String(payload);
        return bytes ? { media_type: mediaType, bytes } : null;
    }
    const decoded = decodePercentEncodedString(payload);
    return decoded ? { media_type: mediaType, bytes: utf8Bytes(decoded) } : null;
}

/** Decodes percent-encoded text without accepting malformed escape sequences. */
function decodePercentEncodedString(text) {
    if (!/%[0-9a-fA-F]{2}/.test(text)) return null;
    try {
        return decodeURIComponent(text.replace(/\+/g, "%20"));
    } catch {
        return null;
    }
}

/** Encodes JavaScript text as UTF-8 bytes. */
function utf8Bytes(text) {
    return new TextEncoder().encode(text);
}

/** Returns true when a payload is likely a complete structured CBOR item. */
function looksLikeCbor(bytes) {
    if (!bytes?.length || bytes.length > 1024 * 1024) return false;
    const major = bytes[0] >> 5;
    return major === 4 || major === 5 || major === 6;
}

/** Decodes strict base64/base64url text without accepting arbitrary short strings. */
function decodeBase64String(text) {
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
    let normalized = text.replace(/-/g, "+").replace(/_/g, "/");
    if (normalized.length % 4 === 1) return null;
    while (normalized.length % 4) normalized += "=";
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) || /=[^=]/.test(normalized)) return null;

    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const out = [];
    for (let i = 0; i < normalized.length; i += 4) {
        const chunk = normalized.slice(i, i + 4);
        const vals = Array.from(chunk, (ch) => ch === "=" ? 0 : alphabet.indexOf(ch));
        if (vals.some((v) => v < 0)) return null;
        const n = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];
        out.push((n >> 16) & 0xff);
        if (chunk[2] !== "=") out.push((n >> 8) & 0xff);
        if (chunk[3] !== "=") out.push(n & 0xff);
    }
    return new Uint8Array(out);
}

/** Decodes known embedded metadata containers inside binary objects. */
function decodeEmbeddedObjectMetadata(bytes, mimeType) {
    const result = {};
    const mt = (mimeType || "").toLowerCase();
    const image = decodeImageMetadata(bytes, mimeType);
    if (image) result.object_image = image;
    if (mt.includes("c2pa") || mt.includes("jumbf") || looksLikeBoxSequence(bytes)) {
        const jumbf = parseJumbfContainer(bytes);
        if (jumbf?.boxes?.length) result.object_jumbf = jumbf;
    }
    const unwrapped = unwrapEncodedBytes(bytes);
    if (unwrapped) {
        if (unwrapped.format === "json") result.object_json = unwrapped.json;
        else if (unwrapped.format === "cbor") result.object_cbor = unwrapped.cbor;
        else if (unwrapped.format !== "jumbf") result.object_unwrapped = unwrapped;
    }
    return result;
}

/** Extracts compact JPEG/PNG metadata without retaining image bytes. */
function decodeImageMetadata(bytes, mimeType = "") {
    const mt = (mimeType || "").toLowerCase();
    if ((mt.includes("png") || detectBinaryFormat(bytes) === "PNG") && bytes?.length >= 24)
        return parsePngMetadata(bytes);
    if ((mt.includes("jpeg") || mt.includes("jpg") || detectBinaryFormat(bytes) === "JPEG") && bytes?.length >= 4)
        return parseJpegMetadata(bytes);
    return null;
}

/** Parses PNG dimensions and textual/provenance chunks. */
function parsePngMetadata(bytes) {
    if (bytesToHex(bytes.slice(0, 8)) !== "89504e470d0a1a0a") return null;
    const out = { format: "PNG", chunks: [] };
    let off = 8;
    while (off + 12 <= bytes.length && out.chunks.length < 200) {
        const length = u32be(bytes, off);
        const type = ascii4(bytes, off + 4);
        const dataOff = off + 8;
        const end = dataOff + length;
        if (end + 4 > bytes.length) break;
        const data = bytes.slice(dataOff, end);
        const chunk = { type, length };
        if (type === "IHDR" && data.length >= 8) {
            out.width = u32be(data, 0);
            out.height = u32be(data, 4);
        } else if (type === "tEXt") {
            const nul = data.indexOf(0);
            if (nul >= 0) {
                const key = decodeLatin1Trim(data.slice(0, nul));
                const value = decodeLatin1Trim(data.slice(nul + 1));
                Object.assign(chunk, { key, value, ...decodedTextField(value, "value_decoded") });
            }
        } else if (type === "iTXt") {
            const nul = data.indexOf(0);
            const key = nul >= 0 ? decodeLatin1Trim(data.slice(0, nul)) : null;
            let text = null, language = null, translated_keyword = null;
            if (nul >= 0 && nul + 2 < data.length) {
                let pos = nul + 3;
                const languageEnd = data.indexOf(0, pos);
                language = languageEnd >= 0 ? safeUtf8(data.slice(pos, languageEnd)).trim() || null : null;
                pos = languageEnd >= 0 ? languageEnd + 1 : pos;
                const translatedEnd = data.indexOf(0, pos);
                translated_keyword = translatedEnd >= 0 ? safeUtf8(data.slice(pos, translatedEnd)).trim() || null : null;
                pos = translatedEnd >= 0 ? translatedEnd + 1 : pos;
                text = safeUtf8(data.slice(pos)).replace(/\u0000/g, "").trim() || null;
            }
            Object.assign(chunk, { key, language, translated_keyword, text, ...decodedTextField(text, "text_decoded") });
            if (/xmp/i.test(key || "") && text) out.xmp = text;
        } else if (type === "eXIf") {
            chunk.exif = parseTiffExif(data) || { byte_length: data.length, ...decodeBinaryPayload(data, "data") };
            out.exif = chunk.exif;
        } else if (type === "caBX" || type === "c2pa" || looksLikeBoxSequence(data)) {
            const jumbf = parseJumbfContainer(data);
            if (jumbf?.boxes?.length) {
                chunk.jumbf = jumbf;
                out.c2pa = jumbf;
            }
        }
        out.chunks.push(chunk);
        off = end + 4;
        if (type === "IEND") break;
    }
    return out;
}

/** Parses JPEG APP metadata segments including EXIF, XMP and JUMBF/C2PA. */
function parseJpegMetadata(bytes) {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    const out = { format: "JPEG", segments: [] };
    let off = 2;
    while (off + 4 <= bytes.length && out.segments.length < 200) {
        if (bytes[off] !== 0xff) break;
        while (bytes[off] === 0xff) off++;
        const marker = bytes[off++];
        if (marker === 0xda || marker === 0xd9) break;
        if (off + 2 > bytes.length) break;
        const length = u16be(bytes, off);
        const dataOff = off + 2;
        const end = dataOff + length - 2;
        if (length < 2 || end > bytes.length) break;
        const data = bytes.slice(dataOff, end);
        const name = marker >= 0xe0 && marker <= 0xef ? `APP${marker - 0xe0}` : `0x${marker.toString(16)}`;
        const seg = { marker: name, length };
        const idEnd = data.indexOf(0);
        const id = idEnd >= 0 ? safeUtf8(data.slice(0, idEnd)).trim() : safeUtf8(data.slice(0, Math.min(data.length, 32))).trim();
        if (id) seg.identifier = id;
        if (marker === 0xe1 && id.startsWith("Exif")) {
            seg.exif = parseTiffExif(data.slice(6)) || { byte_length: Math.max(0, data.length - 6) };
            out.exif = seg.exif;
        } else if (marker === 0xe1 && id.startsWith("http://ns.adobe.com/xap/1.0/")) {
            const text = safeUtf8(data.slice(idEnd + 1)).replace(/\u0000/g, "").trim();
            seg.xmp = text;
            out.xmp = text;
        } else if (marker === 0xeb && (/JUMBF|c2pa/i.test(id) || indexOfAscii(data, "jumb", 0, data.length) >= 4)) {
            const start = Math.max(0, indexOfAscii(data, "jumb", 0, data.length) - 4);
            const jumbf = parseJumbfContainer(data.slice(start));
            if (jumbf?.boxes?.length) {
                seg.jumbf = jumbf;
                out.c2pa = jumbf;
            }
        }
        out.segments.push(seg);
        off = end;
    }
    return out;
}

/** Parses selected TIFF/EXIF fields useful for OSINT and provenance review. */
function parseTiffExif(bytes) {
    if (!bytes || bytes.length < 8) return null;
    const le = bytes[0] === 0x49 && bytes[1] === 0x49;
    const be = bytes[0] === 0x4d && bytes[1] === 0x4d;
    if (!le && !be) return null;
    const r16 = (off) => le ? u16le(bytes, off) : u16be(bytes, off);
    const r32 = (off) => le ? u32le(bytes, off) : u32be(bytes, off);
    if (r16(2) !== 42) return null;

    const ifd0 = parseExifIfd(bytes, r32(4), r16, r32);
    const exif = parseExifIfd(bytes, numberValue(ifd0[0x8769]), r16, r32);
    const gps = parseExifIfd(bytes, numberValue(ifd0[0x8825]), r16, r32);
    const result = { byte_length: bytes.length };
    const ifd0Mapped = mapExifTags(ifd0, EXIF_IFD0_TAGS);
    const exifMapped = mapExifTags(exif, EXIF_SUBIFD_TAGS);
    const gpsMapped = mapGpsTags(gps);
    if (Object.keys(ifd0Mapped).length) result.ifd0 = ifd0Mapped;
    if (Object.keys(exifMapped).length) result.exif = exifMapped;
    if (Object.keys(gpsMapped).length) result.gps = gpsMapped;
    return Object.keys(result).length > 1 ? result : null;
}

/** Parses one TIFF IFD into raw tag values. */
function parseExifIfd(bytes, off, r16, r32) {
    if (!off || off + 2 > bytes.length) return {};
    const count = Math.min(r16(off), 256);
    const entries = {};
    for (let i = 0, pos = off + 2; i < count && pos + 12 <= bytes.length; i++, pos += 12) {
        const tag = r16(pos);
        const type = r16(pos + 2);
        const countValue = r32(pos + 4);
        const unit = TIFF_TYPE_SIZES[type] || 0;
        if (!unit || countValue > 100000) continue;
        const byteLength = unit * countValue;
        const valueOff = byteLength <= 4 ? pos + 8 : r32(pos + 8);
        if (valueOff + byteLength > bytes.length) continue;
        entries[tag] = readExifValue(bytes, valueOff, type, countValue, r16, r32);
    }
    return entries;
}

/** Reads one TIFF tag value. */
function readExifValue(bytes, off, type, count, r16, r32) {
    if (type === 2) return safeUtf8(bytes.slice(off, off + count)).replace(/\u0000/g, "").trim();
    if (type === 1 || type === 7) return count === 1 ? bytes[off] : { byte_length: count, hex_preview: bytesToHex(bytes.slice(off, off + Math.min(count, 64))) };
    const values = [];
    for (let i = 0; i < count; i++) {
        const pos = off + i * (TIFF_TYPE_SIZES[type] || 1);
        if (type === 3) values.push(r16(pos));
        else if (type === 4) values.push(r32(pos));
        else if (type === 5) values.push(rationalValue(r32(pos), r32(pos + 4)));
        else if (type === 9) values.push(s32Value(r32(pos)));
        else if (type === 10) values.push(rationalValue(s32Value(r32(pos)), s32Value(r32(pos + 4))));
    }
    return values.length === 1 ? values[0] : values;
}

/** Maps selected EXIF tags to stable field names. */
function mapExifTags(entries, mapping) {
    const out = {};
    for (const [tag, key] of Object.entries(mapping)) {
        const value = entries[Number(tag)];
        if (value !== undefined && value !== "") {
            out[key] = value;
            if (typeof value === "string") Object.assign(out, decodedTextField(value, `${key}_decoded`));
        }
    }
    return out;
}

/** Maps GPS EXIF tags and computes decimal coordinates when possible. */
function mapGpsTags(entries) {
    const out = mapExifTags(entries, EXIF_GPS_TAGS);
    const lat = gpsDegrees(entries[0x0002], entries[0x0001]);
    const lon = gpsDegrees(entries[0x0004], entries[0x0003]);
    if (lat !== null && lon !== null) {
        out.latitude = lat;
        out.longitude = lon;
        out.coordinates = `${lat}, ${lon}`;
    }
    const altitude = numberValue(entries[0x0006]);
    if (altitude !== null) out.altitude_meters = entries[0x0005] === 1 ? -altitude : altitude;
    return out;
}

/** Converts EXIF GPS DMS rationals to signed decimal degrees. */
function gpsDegrees(value, ref) {
    if (!Array.isArray(value) || value.length < 3) return null;
    const nums = value.map(numberValue);
    if (nums.some((n) => n === null)) return null;
    const sign = /^[SW]$/i.test(String(ref || "")) ? -1 : 1;
    return sign * (nums[0] + nums[1] / 60 + nums[2] / 3600);
}

/** Creates a compact rational value. */
function rationalValue(numerator, denominator) {
    if (!denominator) return { numerator, denominator, value: null };
    return { numerator, denominator, value: numerator / denominator };
}

/** Converts EXIF numeric wrappers to numbers. */
function numberValue(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "object" && "value" in value) return numberValue(value.value);
    return null;
}

/** Converts unsigned 32-bit to signed 32-bit. */
function s32Value(value) {
    return value > 0x7fffffff ? value - 0x100000000 : value;
}

/** Records where a C2PA manifest store was found and applies its decoded fields. */
function recordC2paCarrier(report, carrier, jumbf) {
    report.provenance.c2pa.present = true;
    pushUnique(report.detections.provenance_systems, "c2pa");
    if (!report.provenance.c2pa.carrier) report.provenance.c2pa.carrier = carrier;
    applyC2paJumbfMetadata(report, jumbf);
}

/** Reads the FullBox header and purpose string that precede JUMBF data in a C2PA uuid box. */
function readC2paUuidHeader(b, off, end) {
    // Tolerate writers that omit the header and store JUMBF directly after the UUID
    if (ascii4(b, off + 4) === "jumb") return { purpose: null, next: off };
    const purposeField = readNullTerminated(b.subarray(0, end), off + 4, 0);
    const purpose = decodeLatin1Trim(purposeField.valueBytes) || null;
    // Every purpose except "merkle" is followed by a 64-bit offset to the first Merkle box
    const next = purposeField.next + (purpose === "merkle" ? 0 : 8);
    return { purpose, next: Math.min(next, end) };
}

/** Finds the active manifest, which C2PA defines as the last manifest in the store. */
function findActiveC2paManifest(jumbf) {
    // The last manifest is unknown if the box limit cut the store short
    if (jumbf.truncated) return null;
    const store = jumbf.boxes?.find((box) => box.description?.label === "c2pa");
    const manifests = (store?.children || []).filter((box) => box.type === "jumb" && box.description?.label);
    if (manifests.length) {
        const active = manifests[manifests.length - 1];
        return { urn: active.description.label, path: active.path };
    }
    const urns = (jumbf.labels || []).filter((label) => /^urn:(c2pa|uuid):/i.test(label));
    return urns.length ? { urn: urns[urns.length - 1], path: null } : null;
}

/** Returns the text of a CBOR string, which may have been expanded with a decoded sidecar. */
function c2paText(value) {
    const text = typeof value === "string" ? value : value?.value;
    return typeof text === "string" && text ? text : null;
}

/** Names the software that produced a claim (v1 claim_generator or v2 claim_generator_info). */
function c2paClaimGenerator(claim) {
    const info = Array.isArray(claim?.claim_generator_info) ? claim.claim_generator_info[0] : claim?.claim_generator_info;
    const name = c2paText(info?.name);
    if (name) return [name, c2paText(info.version)].filter(Boolean).join(" ");
    return c2paText(claim?.claim_generator);
}

/** Copies claim and signature summary fields from one of the active manifest's payloads. */
function applyActiveC2paPayload(c2pa, label, value) {
    if (/^c2pa\.claim(\.v\d+)?$/.test(label || "")) {
        const store = c2pa.manifest_store;
        store.claim_generator = store.claim_generator || c2paClaimGenerator(value);
        store.instance_id = store.instance_id || c2paText(value?.instanceID);
    } else if (label === "c2pa.signature") {
        c2pa.signature.algorithm = c2pa.signature.algorithm || value?.protected_headers?.alg?.name || null;
    }
}

/** Applies decoded C2PA/JUMBF fields to the normalized provenance layer. */
function applyC2paJumbfMetadata(report, jumbf) {
    if (!jumbf) return;

    const activeManifest = findActiveC2paManifest(jumbf);
    if (activeManifest && !report.provenance.c2pa.manifest_store.active_manifest_urn)
        report.provenance.c2pa.manifest_store.active_manifest_urn = activeManifest.urn;
    report.provenance.c2pa.jumbf = {
        format: jumbf.format,
        box_count: jumbf.box_count,
        truncated: jumbf.truncated,
        labels: jumbf.labels,
        boxes: jumbf.boxes,
    };

    for (const payload of jumbf.decoded_payloads || []) {
        const rawValue = payload.json ?? payload.cbor ?? payload.text ?? null;
        const value = normalizeC2paAssertionValue(payload.label, rawValue);
        report.provenance.c2pa.assertions.push({
            source: payload.path,
            type: payload.type,
            label: payload.label || null,
            value,
        });
        if (activeManifest?.path && payload.path.startsWith(`${activeManifest.path}.`))
            applyActiveC2paPayload(report.provenance.c2pa, payload.label, value);
    }
}

/** Adds C2PA-specific structure around generic CBOR values where the encoding is known. */
function normalizeC2paAssertionValue(label, value) {
    if (label === "c2pa.signature" && value?.tag === 18 && Array.isArray(value.value))
        return normalizeCoseSign1(value);
    return value;
}

/** Expands COSE_Sign1 from CBOR tag 18 into named fields instead of positional array indexes. */
function normalizeCoseSign1(tagged) {
    const [protectedBytes, unprotectedHeaders, payload, signature] = tagged.value;
    const result = {
        tag: tagged.tag,
        structure: "COSE_Sign1",
    };

    if (protectedBytes?.type === "bytes") {
        result.protected_bytes = compactByteSummary(protectedBytes);
        if (protectedBytes.decoded_cbor)
            result.protected_headers = labelCoseHeaders(protectedBytes.decoded_cbor);
    } else {
        result.protected = protectedBytes;
    }

    result.unprotected_headers = labelCoseHeaders(unprotectedHeaders);
    result.payload = payload;
    result.signature = signature;
    return result;
}

/** Keeps byte-string evidence while moving decoded nested structure into named fields. */
function compactByteSummary(value) {
    if (!value || typeof value !== "object") return value;
    const compact = { ...value };
    delete compact.decoded_cbor;
    delete compact.decoded_cbor_bytes_read;
    return compact;
}

/** Replaces numeric COSE header labels with stable names and decodes common algorithm ids. */
function labelCoseHeaders(headers) {
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return headers;
    const labelled = {};
    for (const [key, value] of Object.entries(headers)) {
        const label = COSE_HEADER_LABELS[key] || key;
        if (label === "alg") {
            labelled.alg = {
                id: value,
                name: COSE_ALGORITHMS[String(value)] || null,
            };
        } else {
            labelled[label] = value;
        }
    }
    return labelled;
}

/** Returns true when JSON text nests arrays or objects more deeply than the limit. */
function jsonNestingExceeds(text, limit) {
    let depth = 0, inString = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === "\\") i++;
            else if (ch === "\"") inString = false;
        } else if (ch === "\"") {
            inString = true;
        } else if (ch === "[" || ch === "{") {
            if (++depth > limit) return true;
        } else if (ch === "]" || ch === "}") {
            depth--;
        }
    }
    return false;
}

/** Parses a JSON-looking text value, returning null when it is not JSON. */
function parseJsonValue(text) {
    if (!text) return null;
    const trimmed = text.trim();
    if (trimmed[0] !== "{" && trimmed[0] !== "[") return null;
    // Deeper values overflow the stack when the report is serialised, so leave them as text
    if (jsonNestingExceeds(trimmed, 200)) return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        return null;
    }
}

/** Parses JSON text and recursively unwraps encoded string values inside it. */
function parseJsonMetadataValue(text, depth = 0) {
    const parsed = parseJsonValue(text);
    return parsed !== null ? unwrapJsonValue(parsed, depth + 1) : null;
}

/** Returns a best-effort text representation only when bytes look textual. */
function decodePrintableText(bytes) {
    const text = safeUtf8(bytes).replace(/\u0000/g, "").trim();
    if (!text) return null;

    let printable = 0;
    for (const ch of text) {
        const code = ch.codePointAt(0);
        if (code === 0xfffd) continue;
        if (code === 0x09 || code === 0x0a || code === 0x0d || code >= 0x20) printable++;
    }

    return printable / text.length >= 0.85 ? text : null;
}

/** Summarizes byte distribution without retaining payload bytes. */
function summarizeByteDistribution(bytes) {
    const counts = new Array(256).fill(0);
    let nonzero = 0;
    for (const byte of bytes) {
        counts[byte]++;
        if (byte !== 0) nonzero++;
    }
    return {
        zero_filled: bytes.length > 0 && nonzero === 0,
        nonzero_bytes: nonzero,
        zero_bytes: bytes.length - nonzero,
        unique_byte_values: counts.filter(Boolean).length,
        entropy: Number(shannonEntropy(counts, bytes.length).toFixed(3)),
    };
}

/** Computes Shannon entropy from byte counts. */
function shannonEntropy(counts, total) {
    if (!total) return 0;
    let entropy = 0;
    for (const count of counts) {
        if (!count) continue;
        const p = count / total;
        entropy -= p * Math.log2(p);
    }
    return entropy;
}

/** Extracts bounded printable ASCII/UTF-8-ish strings from binary payloads. */
function extractPrintableStrings(bytes, minLength = 5, maxStrings = 20) {
    const strings = [];
    let start = -1, chars = [];
    const flush = () => {
        if (chars.length >= minLength) strings.push({ offset: start, length: chars.length, value: chars.join("") });
        start = -1;
        chars = [];
    };
    for (let i = 0; i < bytes.length && strings.length < maxStrings; i++) {
        const byte = bytes[i];
        if (byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte <= 0x7e)) {
            if (start < 0) start = i;
            chars.push(String.fromCharCode(byte));
        } else {
            flush();
        }
    }
    if (strings.length < maxStrings) flush();
    return strings.slice(0, maxStrings);
}

/** Encodes a byte array as lowercase hex. */
function bytesToHex(bytes) {
    return Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Encodes bytes as base64 without depending on Node-only Buffer. */
function bytesToBase64(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
        const chunk = bytes.slice(i, i + 0x8000);
        binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
}

/** Returns true when a byte range starts with an ISO BMFF/JUMBF-style box. */
function looksLikeBoxSequence(bytes) {
    if (!bytes || bytes.length < 8) return false;
    const size = u32be(bytes, 0);
    const type = ascii4(bytes, 4);
    return size >= 8 && size <= bytes.length && /^[A-Za-z0-9 _-]{4}$/.test(type);
}

/** Extracts useful MP4/M4A technical fields from movie, track, media and sample-entry atoms. */
function parseMp4TechnicalMetadata(b, atoms, flatAtoms) {
    const technical = {};
    const ftyp = flatAtoms.find((atom) => atom.type === "ftyp" && atom.depth === 0);
    if (ftyp) technical.file_type = parseMp4Ftyp(b, ftyp);

    const mvhd = findFirstAtom(atoms, "moov.mvhd");
    if (mvhd) technical.movie = parseMp4MovieHeader(b, mvhd);

    const mdatAtoms = flatAtoms.filter((atom) => atom.type === "mdat").map((atom) => {
        const headerSize = atom.data_offset - atom.offset;
        const availableSize = atom.truncated ? atom.available_size : atom.size;
        return {
            offset: atom.offset,
            size: atom.size,
            data_offset: atom.data_offset,
            data_size: Math.max(0, availableSize - headerSize),
            ...(atom.truncated ? { truncated: true, available_size: atom.available_size } : {}),
        };
    });
    if (mdatAtoms.length) technical.media_data = mdatAtoms;

    const moov = atoms.find((atom) => atom.type === "moov");
    const tracks = [];
    for (const trak of childAtoms(moov, "trak")) {
        const track = parseMp4TrackMetadata(b, trak);
        if (track) tracks.push(track);
    }
    if (tracks.length) technical.tracks = tracks;

    const duration = technical.movie?.duration_seconds;
    if (duration > 0) {
        technical.estimated_bit_rate = Math.round((b.length * 8) / duration);
        const mediaBytes = mdatAtoms.reduce((sum, atom) => sum + (atom.data_size || 0), 0);
        if (mediaBytes) technical.estimated_media_bit_rate = Math.round((mediaBytes * 8) / duration);
    }
    if (technical.movie?.time_scale) {
        for (const track of tracks) {
            if (track.track_header?.duration !== undefined && track.track_header.duration_seconds === undefined)
                track.track_header.duration_seconds = track.track_header.duration / technical.movie.time_scale;
        }
    }

    const hasTechnicalDetails = !!(technical.movie || technical.media_data || technical.tracks);
    return hasTechnicalDetails ? technical : null;
}

/** Builds attribution-focused MP4 forensic summaries from atoms and decoded metadata. */
function parseMp4ForensicMetadata(b, flatAtoms, technical, ilstItems, udtaItems, payloads) {
    const timeline = analyseMp4Timeline(technical);
    const handlerVendors = flatAtoms
        .filter((atom) => atom.type === "hdlr")
        .map((atom) => ({ path: atom.path, offset: atom.offset, ...parseMp4Handler(b, atom) }))
        .filter((handler) => handler.handler_vendor_id || handler.handler_type || handler.handler_name);
    const softwareIndicators = collectMp4SoftwareIndicators(ilstItems, udtaItems, payloads, handlerVendors);
    const slack = analyseMp4SlackAtoms(b, flatAtoms);
    const mediaAccounting = analyseMp4MediaAccounting(technical);
    const consistencyChecks = collectMp4ConsistencyChecks(technical, timeline, mediaAccounting, slack);
    const absentIndicators = collectMp4AbsentAttributionMarkers(flatAtoms, ilstItems, udtaItems, payloads);
    const signals = [];
    const limitations = [
        "MP4/M4A metadata is editable; embedded timestamps and software hints need mailbox, filesystem, or capture-context corroboration.",
    ];

    for (const indicator of softwareIndicators) {
        if (indicator.attribution_strength !== "none") {
            signals.push({
                source: indicator.source,
                evidence: indicator.value,
                interpretation: indicator.interpretation,
                confidence: indicator.attribution_strength,
            });
        }
    }
    if (timeline?.all_times_identical && timeline.unique_times?.[0]) {
        signals.push({
            source: "mp4:mvhd/tkhd/mdhd",
            evidence: timeline.unique_times[0],
            interpretation: "QuickTime creation/modification timestamps are internally consistent.",
            confidence: "contextual",
        });
    }
    if (absentIndicators.length)
        limitations.push(`No embedded ${absentIndicators.join(", ")} attribution marker(s) found.`);

    const hasFindings = timeline || handlerVendors.length || softwareIndicators.length ||
        slack?.free_atoms?.length || mediaAccounting || consistencyChecks.length || absentIndicators.length;
    return hasFindings ? {
        timeline,
        handler_vendors: handlerVendors,
        software_indicators: softwareIndicators,
        slack,
        media_accounting: mediaAccounting,
        consistency_checks: consistencyChecks,
        absent_indicators: absentIndicators,
        signals,
        limitations,
    } : null;
}

/** Summarizes MP4 timestamp agreement across movie, track and media headers. */
function analyseMp4Timeline(technical) {
    if (!technical) return null;
    const entries = [];
    const add = (source, fields) => {
        if (!fields) return;
        if (fields.creation_time_iso) entries.push({ source, field: "creation_time", value: fields.creation_time_iso });
        if (fields.modification_time_iso) entries.push({ source, field: "modification_time", value: fields.modification_time_iso });
    };
    add("movie_header", technical.movie);
    for (const [idx, track] of (technical.tracks || []).entries()) {
        add(`track_${idx + 1}_header`, track.track_header);
        add(`track_${idx + 1}_media`, track.media);
    }
    const uniqueTimes = [...new Set(entries.map((entry) => entry.value))];
    return entries.length ? {
        entries,
        unique_times: uniqueTimes,
        all_times_identical: uniqueTimes.length === 1,
    } : null;
}

/** Collects software/device/provenance hints from MP4 metadata and handlers. */
function collectMp4SoftwareIndicators(ilstItems, udtaItems, payloads, handlerVendors) {
    const indicators = [];
    const add = (source, type, value, attribution_strength, interpretation) =>
        indicators.push({ source, type, value, attribution_strength, interpretation });
    for (const item of [...(ilstItems || []), ...(udtaItems || [])]) {
        const source = `mp4:${item.source_type || "ilst"}:${item.key}`;
        const mapped = MP4_TO_COMMON[item.key];
        if (["software", "make", "model"].includes(mapped) && item.value)
            add(source, mapped, item.value, "medium", `${mapped} metadata is an embedded writer/device hint, not proof of authorship.`);
        if ((mapped === "location" || item.location) && (item.location || item.value))
            add(source, "location", item.location || item.value, "medium", "Location metadata can attribute capture context if corroborated.");
        if (item.key === "iTunSMPB" || /com\.apple\.iTunes/i.test(item.mean || ""))
            add(source, "itunes_gapless", item.itunes_gapless || item.value || "iTunSMPB", "weak", "Apple/iTunes-style gapless playback metadata indicates a compatible MP4 writer path, not a creator identity.");
    }
    for (const handler of handlerVendors || []) {
        if (!handler.handler_vendor_id) continue;
        add(
            `mp4:${handler.path}`,
            "handler_vendor",
            handler.handler_vendor_name ?
                `${handler.handler_vendor_id} (${handler.handler_vendor_name})` :
                handler.handler_vendor_id,
            handler.handler_vendor_id === "appl" ? "weak" : "contextual",
            "Handler vendor IDs are container writer hints and can be generic."
        );
    }
    for (const payload of payloads || []) {
        const kind = payload.object_jumbf || /c2pa|jumbf/i.test(payload.content_type || payload.type || "") ? "c2pa" :
            /xmp|xml/i.test(payload.content_type || payload.type || "") ? "xmp" : null;
        if (kind) add(
            `mp4:${payload.path}`,
            kind === "c2pa" ? "provenance_payload" : "xmp_payload",
            payload.content_type || payload.type,
            kind === "c2pa" ? "strong" : "medium",
            kind === "c2pa" ?
                "C2PA/JUMBF payloads can carry signed provenance when validated." :
                "XMP can contain creator/software fields but is unsigned unless paired with provenance."
        );
    }
    return indicators;
}

/** Summarizes non-media filler/slack atoms such as free/skip/wide. */
function analyseMp4SlackAtoms(b, flatAtoms) {
    const freeAtoms = flatAtoms
        .filter((atom) => ["free", "skip", "wide"].includes(atom.type))
        .map((atom) => {
            const end = mp4AtomEnd(atom);
            const payload = b.slice(atom.data_offset, end);
            const strings = extractPrintableStrings(payload, 5, 10);
            return {
                type: atom.type,
                path: atom.path,
                offset: atom.offset,
                size: atom.size,
                payload_bytes: payload.length,
                ...summarizeByteDistribution(payload),
                ...(strings.length ? { printable_strings: strings } : {}),
            };
        });
    return freeAtoms.length ? { free_atoms: freeAtoms } : null;
}

/** Compares described samples with mdat payload bytes. */
function analyseMp4MediaAccounting(technical) {
    const mediaDataBytes = (technical?.media_data || []).reduce((sum, atom) => sum + (atom.data_size || 0), 0);
    if (!mediaDataBytes) return null;
    let describedSampleBytes = 0, sampleCount = 0, chunkCount = 0;
    const tracks = [];
    for (const [idx, track] of (technical.tracks || []).entries()) {
        const sizes = track.sample_table?.sample_sizes;
        const timing = track.sample_table?.time_to_sample;
        const chunks = track.sample_table?.chunk_offsets;
        if (!sizes && !timing && !chunks) continue;
        const summary = {
            track: track.track_header?.track_id ?? idx + 1,
            handler_type: track.handler_type || null,
            sample_count: sizes?.sample_count ?? timing?.total_sample_count ?? null,
            described_sample_bytes: sizes?.total_size ?? null,
            chunk_count: chunks?.entry_count ?? null,
        };
        if (summary.described_sample_bytes !== null) describedSampleBytes += summary.described_sample_bytes;
        if (summary.sample_count !== null) sampleCount += summary.sample_count;
        if (summary.chunk_count !== null) chunkCount += summary.chunk_count;
        tracks.push(summary);
    }
    const delta = describedSampleBytes ? mediaDataBytes - describedSampleBytes : null;
    return {
        media_data_bytes: mediaDataBytes,
        described_sample_bytes: describedSampleBytes || null,
        sample_count: sampleCount || null,
        chunk_count: chunkCount || null,
        ...(delta !== null ? {
            fully_accounted_for: delta === 0,
            unreferenced_media_bytes_estimate: Math.max(0, delta),
            overdescribed_sample_bytes_estimate: Math.max(0, -delta),
        } : {}),
        tracks,
    };
}

/** Converts forensic observations into simple pass/warn checks. */
function collectMp4ConsistencyChecks(technical, timeline, mediaAccounting, slack) {
    const checks = [];
    const add = (check, status, detail) => checks.push({ check, status, detail });
    if (timeline?.entries?.length) {
        add(
            "timestamp_consistency",
            timeline.all_times_identical ? "pass" : "warn",
            timeline.all_times_identical ?
                "Movie, track and media timestamps agree." :
                "Movie, track or media timestamps differ."
        );
    }
    if (mediaAccounting?.described_sample_bytes) {
        add(
            "media_data_accounting",
            mediaAccounting.fully_accounted_for ? "pass" : "warn",
            mediaAccounting.fully_accounted_for ?
                "mdat payload bytes are fully accounted for by sample-size tables." :
                "Sample-size totals do not match mdat payload bytes."
        );
    }
    for (const atom of slack?.free_atoms || []) {
        add(
            `${atom.type}_atom_payload`,
            atom.nonzero_bytes ? "warn" : "pass",
            atom.nonzero_bytes ?
                `${atom.nonzero_bytes} non-zero byte(s) found in ${atom.type} payload.` :
                `${atom.type} payload is zero-filled.`
        );
    }
    for (const [idx, track] of (technical?.tracks || []).entries()) {
        const entry = track.sample_description?.entries?.[0] || {};
        const asc = entry.esds?.audio_specific_config || {};
        if (entry.channel_count && asc.channel_configuration && entry.channel_count !== asc.channel_configuration)
            add("aac_channel_count_mismatch", "info", `Track ${track.track_header?.track_id ?? idx + 1} sample entry declares ${entry.channel_count} channel(s), AAC config declares ${asc.channel_configuration}.`);
    }
    return checks;
}

/** Notes common attribution markers that were explicitly absent. */
function collectMp4AbsentAttributionMarkers(flatAtoms, ilstItems, udtaItems, payloads) {
    const items = [...(ilstItems || []), ...(udtaItems || [])];
    const keys = new Set(items.map((item) => item.key));
    const mapped = new Set(items.map((item) => MP4_TO_COMMON[item.key]).filter(Boolean));
    const absent = [];
    if (!keys.has("\xa9ART") && !keys.has("com.apple.quicktime.artist"))
        absent.push("artist/author");
    if (!mapped.has("software") && !mapped.has("make") && !mapped.has("model"))
        absent.push("software/device");
    if (!mapped.has("location") && !items.some((item) => item.location))
        absent.push("GPS/location");
    if (!flatAtoms.some((atom) => atom.type === "uuid"))
        absent.push("uuid");
    if (!payloads?.some((payload) => /xmp|xml/i.test(payload.content_type || payload.type || "")))
        absent.push("XMP");
    if (!payloads?.some((payload) => payload.object_jumbf || /c2pa|jumbf/i.test(payload.content_type || payload.type || "")) &&
        !flatAtoms.some((atom) => atom.type === "c2pa"))
        absent.push("C2PA/JUMBF");
    return absent;
}

/** Parses the top-level ftyp atom. */
function parseMp4Ftyp(b, atom) {
    const end = mp4AtomEnd(atom);
    const brands = [];
    for (let off = atom.data_offset + 8; off + 4 <= end; off += 4) {
        const brand = ascii4(b, off);
        if (brand) brands.push(brand);
    }
    return {
        major_brand: ascii4(b, atom.data_offset),
        minor_version: atom.data_offset + 8 <= end ? u32be(b, atom.data_offset + 4) : null,
        compatible_brands: brands,
    };
}

/** Parses an MP4 mvhd movie header atom. */
function parseMp4MovieHeader(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 20 > end) return null;

    const version = b[atom.data_offset];
    const base = atom.data_offset + 4;
    if (version === 1) {
        if (base + 28 > end) return null;
        const creationTime = Number(u64be(b, base));
        const modificationTime = Number(u64be(b, base + 8));
        const timeScale = u32be(b, base + 16);
        const duration = Number(u64be(b, base + 20));
        return {
            ...compactMp4TimedFields({ version, creationTime, modificationTime, timeScale, duration }),
            ...parseMp4MovieHeaderTail(b, base + 28, end),
        };
    }

    const creationTime = u32be(b, base);
    const modificationTime = u32be(b, base + 4);
    const timeScale = u32be(b, base + 8);
    const duration = u32be(b, base + 12);
    return {
        ...compactMp4TimedFields({ version, creationTime, modificationTime, timeScale, duration }),
        ...parseMp4MovieHeaderTail(b, base + 16, end),
    };
}

/** Parses one MP4 trak atom. */
function parseMp4TrackMetadata(b, trak) {
    const track = {};
    const tkhd = childAtoms(trak, "tkhd")[0];
    if (tkhd) track.track_header = parseMp4TrackHeader(b, tkhd);

    const mdia = childAtoms(trak, "mdia")[0];
    if (mdia) {
        const mdhd = childAtoms(mdia, "mdhd")[0];
        const hdlr = childAtoms(mdia, "hdlr")[0];
        if (mdhd) track.media = parseMp4MediaHeader(b, mdhd);
        if (hdlr) {
            const handler = parseMp4Handler(b, hdlr);
            Object.assign(track, handler);
        }

        const minf = childAtoms(mdia, "minf")[0];
        const smhd = childAtoms(minf, "smhd")[0];
        if (smhd) track.sound_media_header = parseMp4SoundMediaHeader(b, smhd);
        const stbl = childAtoms(minf, "stbl")[0];
        const stsd = childAtoms(stbl, "stsd")[0];
        if (stsd) track.sample_description = parseMp4SampleDescriptions(b, stsd);
        const sampleTable = parseMp4SampleTable(b, stbl);
        if (sampleTable) track.sample_table = sampleTable;
    }

    return Object.keys(track).length ? track : null;
}

/** Parses an MP4 tkhd track header atom. */
function parseMp4TrackHeader(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 24 > end) return null;

    const version = b[atom.data_offset];
    const flags = (b[atom.data_offset + 1] << 16) | (b[atom.data_offset + 2] << 8) | b[atom.data_offset + 3];
    const base = atom.data_offset + 4;
    let creationTime, modificationTime, trackId, duration, afterDuration;
    if (version === 1) {
        if (base + 36 > end) return null;
        creationTime = Number(u64be(b, base));
        modificationTime = Number(u64be(b, base + 8));
        trackId = u32be(b, base + 16);
        duration = Number(u64be(b, base + 28));
        afterDuration = base + 36;
    } else {
        creationTime = u32be(b, base);
        modificationTime = u32be(b, base + 4);
        trackId = u32be(b, base + 8);
        duration = u32be(b, base + 16);
        afterDuration = base + 20;
    }

    const layerOff = afterDuration + 8;
    const volumeOff = afterDuration + 12;
    const matrixOff = afterDuration + 16;
    const sizeOff = matrixOff + 36;
    return {
        ...compactMp4TimedFields({ version, creationTime, modificationTime, duration }),
        flags,
        enabled: !!(flags & 0x01),
        in_movie: !!(flags & 0x02),
        in_preview: !!(flags & 0x04),
        track_id: trackId,
        layer: layerOff + 2 <= end ? s16be(b, layerOff) : null,
        alternate_group: layerOff + 4 <= end ? s16be(b, layerOff + 2) : null,
        volume: volumeOff + 2 <= end ? u16be(b, volumeOff) / 256 : null,
        matrix: matrixOff + 36 <= end ? parseMp4Matrix(b, matrixOff) : null,
        width: sizeOff + 4 <= end ? fixed16_16(b, sizeOff) : null,
        height: sizeOff + 8 <= end ? fixed16_16(b, sizeOff + 4) : null,
    };
}

/** Parses an MP4 mdhd media header atom. */
function parseMp4MediaHeader(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 24 > end) return null;

    const version = b[atom.data_offset];
    const base = atom.data_offset + 4;
    if (version === 1) {
        if (base + 30 > end) return null;
        const creationTime = Number(u64be(b, base));
        const modificationTime = Number(u64be(b, base + 8));
        const timeScale = u32be(b, base + 16);
        const duration = Number(u64be(b, base + 20));
        return {
            ...compactMp4TimedFields({ version, creationTime, modificationTime, timeScale, duration }),
            language: decodeMp4Language(u16be(b, base + 28)),
        };
    }

    const creationTime = u32be(b, base);
    const modificationTime = u32be(b, base + 4);
    const timeScale = u32be(b, base + 8);
    const duration = u32be(b, base + 12);
    return {
        ...compactMp4TimedFields({ version, creationTime, modificationTime, timeScale, duration }),
        language: decodeMp4Language(u16be(b, base + 16)),
    };
}

/** Parses an MP4 hdlr atom. */
function parseMp4Handler(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 12 > end) return {};
    const nameOff = atom.data_offset + 24;
    const name = nameOff < end ? safeUtf8(b.slice(nameOff, end)).replace(/\u0000/g, "").trim() : null;
    const vendorId = cleanMp4FourCc(ascii4(b, atom.data_offset + 12)) ||
        cleanMp4FourCc(ascii4(b, atom.data_offset + 4));
    const handlerType = ascii4(b, atom.data_offset + 8);
    return {
        handler_type: handlerType,
        handler_name: name || MP4_HANDLER_NAMES[handlerType] || null,
        ...(vendorId ? { handler_vendor_id: vendorId, handler_vendor_name: MP4_VENDOR_NAMES[vendorId] || null } : {}),
    };
}

/** Parses MP4 mvhd fields after the duration. */
function parseMp4MovieHeaderTail(b, off, end) {
    if (off + 80 > end) return {};
    return {
        preferred_rate: fixed16_16(b, off),
        preferred_volume: u16be(b, off + 4) / 256,
        matrix: parseMp4Matrix(b, off + 16),
        preview_time: u32be(b, off + 52),
        preview_duration: u32be(b, off + 56),
        poster_time: u32be(b, off + 60),
        selection_time: u32be(b, off + 64),
        selection_duration: u32be(b, off + 68),
        current_time: u32be(b, off + 72),
        next_track_id: u32be(b, off + 76),
    };
}

/** Parses an MP4 sound media header. */
function parseMp4SoundMediaHeader(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 8 > end) return null;
    return {
        version: b[atom.data_offset],
        balance: s16be(b, atom.data_offset + 4) / 256,
    };
}

/** Parses compact MP4 sample-table counters. */
function parseMp4SampleTable(b, stbl) {
    if (!stbl) return null;
    const table = {};
    const stts = childAtoms(stbl, "stts")[0];
    const stsz = childAtoms(stbl, "stsz")[0];
    const stsc = childAtoms(stbl, "stsc")[0];
    const stco = childAtoms(stbl, "stco")[0];
    const co64 = childAtoms(stbl, "co64")[0];
    if (stts) table.time_to_sample = parseMp4TimeToSample(b, stts);
    if (stsz) table.sample_sizes = parseMp4SampleSizes(b, stsz);
    if (stsc) table.sample_to_chunk = parseMp4SampleToChunk(b, stsc);
    if (stco || co64) table.chunk_offsets = parseMp4ChunkOffsets(b, stco || co64);
    return Object.keys(table).length ? table : null;
}

/** Parses stts time-to-sample entries. */
function parseMp4TimeToSample(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 8 > end) return null;
    const entryCount = u32be(b, atom.data_offset + 4);
    const entries = [];
    let totalSampleCount = 0, totalDurationUnits = 0;
    for (let i = 0, off = atom.data_offset + 8; i < entryCount && off + 8 <= end; i++, off += 8) {
        const sampleCount = u32be(b, off);
        const sampleDelta = u32be(b, off + 4);
        totalSampleCount += sampleCount;
        totalDurationUnits += sampleCount * sampleDelta;
        if (entries.length < 20) entries.push({ sample_count: sampleCount, sample_delta: sampleDelta });
    }
    return {
        entry_count: entryCount,
        total_sample_count: totalSampleCount,
        total_duration_units: totalDurationUnits,
        entries,
    };
}

/** Parses stsz sample-size counters without retaining every size. */
function parseMp4SampleSizes(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 12 > end) return null;
    const sampleSize = u32be(b, atom.data_offset + 4);
    const sampleCount = u32be(b, atom.data_offset + 8);
    const preview = [];
    let totalSize = sampleSize ? sampleSize * sampleCount : 0;
    if (!sampleSize) {
        for (let i = 0, off = atom.data_offset + 12; i < sampleCount && off + 4 <= end; i++, off += 4) {
            const size = u32be(b, off);
            totalSize += size;
            if (preview.length < 20) preview.push(size);
        }
    }
    return {
        sample_size: sampleSize,
        sample_count: sampleCount,
        variable_sample_sizes: sampleSize === 0,
        total_size: totalSize,
        ...(preview.length ? { sample_sizes_preview: preview } : {}),
    };
}

/** Parses stsc sample-to-chunk entries. */
function parseMp4SampleToChunk(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 8 > end) return null;
    const entryCount = u32be(b, atom.data_offset + 4);
    const entries = [];
    for (let i = 0, off = atom.data_offset + 8; i < entryCount && off + 12 <= end && entries.length < 20; i++, off += 12) {
        entries.push({
            first_chunk: u32be(b, off),
            samples_per_chunk: u32be(b, off + 4),
            sample_description_index: u32be(b, off + 8),
        });
    }
    return { entry_count: entryCount, entries };
}

/** Parses stco/co64 chunk offsets as a compact preview. */
function parseMp4ChunkOffsets(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 8 > end) return null;
    const entryCount = u32be(b, atom.data_offset + 4);
    const is64 = atom.type === "co64";
    const offsets = [];
    let firstOffset = null, lastOffset = null, minOffset = null, maxOffset = null;
    for (let i = 0, off = atom.data_offset + 8; i < entryCount && off + (is64 ? 8 : 4) <= end; i++, off += is64 ? 8 : 4) {
        const raw = is64 ? u64be(b, off) : BigInt(u32be(b, off));
        const value = raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : raw.toString();
        if (i === 0) firstOffset = value;
        lastOffset = value;
        if (typeof value === "number") {
            minOffset = minOffset === null ? value : Math.min(minOffset, value);
            maxOffset = maxOffset === null ? value : Math.max(maxOffset, value);
        }
        if (offsets.length < 20) offsets.push(value);
    }
    return {
        type: atom.type,
        entry_count: entryCount,
        first_offset: firstOffset,
        last_offset: lastOffset,
        min_offset: minOffset,
        max_offset: maxOffset,
        offsets_preview: offsets,
    };
}

/** Parses MP4 stsd sample entries, including audio sample-entry core fields. */
function parseMp4SampleDescriptions(b, atom) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 8 > end) return null;
    const entryCount = u32be(b, atom.data_offset + 4);
    const entries = [];
    let off = atom.data_offset + 8;

    for (let i = 0; i < entryCount && off + 8 <= end && entries.length < 50; i++) {
        const size = u32be(b, off);
        const format = ascii4(b, off + 4);
        if (size < 8 || off + size > end) break;

        const entry = {
            format,
            size,
            offset: off,
        };
        let extensionStart = off + 8;

        if (MP4_AUDIO_SAMPLE_ENTRIES.has(format) && off + 36 <= off + size) {
            entry.audio_format = format;
            entry.data_reference_index = u16be(b, off + 14);
            entry.channel_count = u16be(b, off + 24);
            entry.sample_size_bits = u16be(b, off + 26);
            entry.sample_rate = u32be(b, off + 32) / 65536;
            extensionStart = off + 36;
        } else if (MP4_VIDEO_SAMPLE_ENTRIES.has(format) && off + 86 <= off + size) {
            entry.video_format = format;
            entry.data_reference_index = u16be(b, off + 14);
            entry.width = u16be(b, off + 32);
            entry.height = u16be(b, off + 34);
            entry.horizontal_resolution = u32be(b, off + 36) / 65536;
            entry.vertical_resolution = u32be(b, off + 40) / 65536;
            entry.frame_count = u16be(b, off + 48);
            entry.compressor_name = decodeMp4CompressorName(b.slice(off + 50, off + 82));
            entry.depth = u16be(b, off + 82);
            extensionStart = off + 86;
        }
        entry.extensions = parseMp4SampleEntryExtensions(b, extensionStart, off + size);
        const esds = entry.extensions.find((extension) => extension.type === "esds");
        if (esds) entry.esds = esds.parsed;

        entries.push(entry);
        off += size;
    }

    return { entry_count: entryCount, entries };
}

/** Decodes the Pascal-style compressor name in MP4 visual sample entries. */
function decodeMp4CompressorName(bytes) {
    if (!bytes?.length) return null;
    const length = Math.min(bytes[0] || 0, 31, bytes.length - 1);
    if (!length) return null;
    return safeUtf8(bytes.slice(1, 1 + length)).replace(/\u0000/g, "").trim() || null;
}

/** Parses child atoms inside an MP4 sample entry. */
function parseMp4SampleEntryExtensions(b, start, end) {
    const extensions = [];
    let off = start;
    while (off + 8 <= end && extensions.length < 50) {
        const size = u32be(b, off);
        const type = ascii4(b, off + 4);
        if (size < 8 || off + size > end) break;
        const extension = {
            type,
            size,
            offset: off,
        };
        if (type === "esds") extension.parsed = parseMp4Esds(b, off + 8, off + size);
        extensions.push(extension);
        off += size;
    }
    return extensions;
}

/** Parses an MPEG-4 Elementary Stream Descriptor atom. */
function parseMp4Esds(b, start, end) {
    if (start + 4 > end) return null;
    const descriptors = parseMp4Descriptors(b, start + 4, end);
    const decoderConfig = findMp4Descriptor(descriptors, 0x04);
    const decoderSpecific = findMp4Descriptor(descriptors, 0x05);
    return {
        object_type_indication: decoderConfig?.object_type_indication ?? null,
        object_type_name: mp4ObjectTypeName(decoderConfig?.object_type_indication),
        stream_type: decoderConfig?.stream_type ?? null,
        buffer_size: decoderConfig?.buffer_size ?? null,
        max_bit_rate: decoderConfig?.max_bit_rate ?? null,
        avg_bit_rate: decoderConfig?.avg_bit_rate ?? null,
        audio_specific_config: decoderSpecific?.audio_specific_config ?? null,
    };
}

/** Parses MP4 descriptor records from an esds payload. */
function parseMp4Descriptors(b, start, end, depth = 0) {
    const descriptors = [];
    if (depth >= 16) return descriptors;
    let off = start;
    while (off < end && descriptors.length < 100) {
        const header = readMp4DescriptorHeader(b, off, end);
        if (!header) break;
        const dataEnd = Math.min(header.data_offset + header.size, end);
        const descriptor = {
            tag: header.tag,
            tag_name: MP4_DESCRIPTOR_NAMES[header.tag] || null,
            size: header.size,
            offset: off,
        };

        if (header.tag === 0x03) {
            descriptor.es_id = header.data_offset + 2 <= dataEnd ? u16be(b, header.data_offset) : null;
            const flags = header.data_offset + 3 <= dataEnd ? b[header.data_offset + 2] : 0;
            let nestedStart = header.data_offset + 3;
            if (flags & 0x80) nestedStart += 2;
            if ((flags & 0x40) && nestedStart < dataEnd) nestedStart += 1 + b[nestedStart];
            if (flags & 0x20) nestedStart += 2;
            descriptor.children = parseMp4Descriptors(b, nestedStart, dataEnd, depth + 1);
        } else if (header.tag === 0x04) {
            if (header.data_offset + 13 <= dataEnd) {
                descriptor.object_type_indication = b[header.data_offset];
                descriptor.stream_type = b[header.data_offset + 1] >> 2;
                descriptor.buffer_size = (b[header.data_offset + 2] << 16) | (b[header.data_offset + 3] << 8) | b[header.data_offset + 4];
                descriptor.max_bit_rate = u32be(b, header.data_offset + 5);
                descriptor.avg_bit_rate = u32be(b, header.data_offset + 9);
                descriptor.children = parseMp4Descriptors(b, header.data_offset + 13, dataEnd, depth + 1);
            }
        } else if (header.tag === 0x05) {
            descriptor.audio_specific_config = parseAacAudioSpecificConfig(b.slice(header.data_offset, dataEnd));
        }

        descriptors.push(descriptor);
        off = dataEnd;
    }
    return descriptors;
}

/** Reads an MP4 descriptor tag and variable-length size field. */
function readMp4DescriptorHeader(b, off, end) {
    if (off >= end) return null;
    const tag = b[off++];
    let size = 0;
    for (let i = 0; i < 4 && off < end; i++) {
        const byte = b[off++];
        size = (size << 7) | (byte & 0x7f);
        if ((byte & 0x80) === 0) return { tag, size, data_offset: off };
    }
    return null;
}

/** Finds the first descriptor with the requested tag. */
function findMp4Descriptor(descriptors, tag) {
    for (const descriptor of descriptors || []) {
        if (descriptor.tag === tag) return descriptor;
        const found = findMp4Descriptor(descriptor.children, tag);
        if (found) return found;
    }
    return null;
}

/** Parses the AAC AudioSpecificConfig bit fields used in esds decoder-specific info. */
function parseAacAudioSpecificConfig(bytes) {
    if (!bytes?.length) return null;
    const reader = makeBitReader(bytes);
    let audioObjectType = reader.read(5);
    if (audioObjectType === 31) audioObjectType = 32 + reader.read(6);
    const samplingFrequencyIndex = reader.read(4);
    let sampleRate = AAC_SAMPLE_RATES[samplingFrequencyIndex] || null;
    if (samplingFrequencyIndex === 15) {
        sampleRate = reader.read(24);
    }
    const channelConfiguration = reader.read(4);
    return {
        audio_object_type: audioObjectType,
        audio_object_type_name: AAC_OBJECT_TYPE_NAMES[audioObjectType] || null,
        sampling_frequency_index: samplingFrequencyIndex,
        sample_rate: sampleRate,
        channel_configuration: channelConfiguration,
        channel_layout: AAC_CHANNELS[channelConfiguration] || null,
    };
}

/** Creates a tiny big-endian bit reader. */
function makeBitReader(bytes) {
    let bitOffset = 0;
    return {
        read(bits) {
            let value = 0;
            for (let i = 0; i < bits; i++) {
                const byte = bytes[bitOffset >> 3] || 0;
                value = (value << 1) | ((byte >> (7 - (bitOffset & 7))) & 1);
                bitOffset++;
            }
            return value;
        },
    };
}

/** Names MP4 object type indications from esds. */
function mp4ObjectTypeName(value) {
    return {
        0x40: "MPEG-4 Audio",
        0x66: "MPEG-2 AAC Main",
        0x67: "MPEG-2 AAC LC",
        0x68: "MPEG-2 AAC SSR",
        0x69: "MPEG-2 Audio",
        0x6b: "MPEG-1 Audio",
    }[value] || null;
}

/** Finds the first atom whose path exactly matches path. */
function findFirstAtom(atoms, path) {
    for (const atom of atoms || []) {
        if (atom.path === path) return atom;
        const found = findFirstAtom(atom.children, path);
        if (found) return found;
    }
    return null;
}

/** Returns where an atom's data really ends, since a malformed file can declare any size up to 2^64. */
function mp4AtomEnd(atom) {
    return atom.offset + (atom.available_size ?? atom.size);
}

/** Returns direct child atoms matching type. */
function childAtoms(atom, type) {
    return (atom?.children || []).filter((child) => child.type === type);
}

/** Converts MP4 1904-epoch seconds to ISO-8601. */
function mp4TimeToIso(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    const unixMillis = (seconds - 2082844800) * 1000;
    const date = new Date(unixMillis);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Creates common time fields for MP4 headers. */
function compactMp4TimedFields({ version, creationTime, modificationTime, timeScale, duration }) {
    const result = {
        version,
        creation_time: creationTime,
        creation_time_iso: mp4TimeToIso(creationTime),
        modification_time: modificationTime,
        modification_time_iso: mp4TimeToIso(modificationTime),
    };
    if (timeScale !== undefined) result.time_scale = timeScale;
    if (duration !== undefined) {
        result.duration = duration;
        if (timeScale > 0) result.duration_seconds = duration / timeScale;
    }
    return result;
}

/** Decodes the ISO 639-2/T packed language code used in mdhd. */
function decodeMp4Language(value) {
    const chars = [
        ((value >> 10) & 0x1f) + 0x60,
        ((value >> 5) & 0x1f) + 0x60,
        (value & 0x1f) + 0x60,
    ];
    const lang = String.fromCharCode(...chars);
    return /^[a-z]{3}$/.test(lang) ? lang : null;
}

/** Decodes a signed 16.16 fixed-point value. */
function fixed16_16(bytes, off) {
    return s32Value(u32be(bytes, off)) / 65536;
}

/** Decodes the MP4 transform matrix into normalized numeric values. */
function parseMp4Matrix(bytes, off) {
    const values = [];
    for (let i = 0; i < 9; i++) {
        const raw = s32Value(u32be(bytes, off + i * 4));
        values.push(i === 8 ? raw / 0x40000000 : raw / 65536);
    }
    return values;
}

/** Keeps printable non-zero MP4 four-character codes only. */
function cleanMp4FourCc(value) {
    return /^[\x20-\x7e]{4}$/.test(value) && value !== "    " ? value : null;
}

/** Parses a JUMBF/ISO BMFF box sequence and decodes JSON/CBOR/XML payload boxes. */
function parseJumbfContainer(bytes) {
    return withDecodeBudget(bytes.length, () => decodeJumbfContainer(bytes), () => ({
        format: "jumbf", box_count: 0, truncated: true, labels: [], boxes: [], decoded_payloads: [],
    }));
}

/** Parses a JUMBF box sequence without checking the nested decoding allowance. */
function decodeJumbfContainer(bytes) {
    const state = { count: 0, maxBoxes: 500 };
    const boxes = parseJumbfBoxes(bytes, 0, bytes.length, [], 0, state);
    const decodedPayloads = [];
    const labels = [];
    collectJumbfPayloads(boxes, [], decodedPayloads, labels);
    stripJumbfDecodedPayloads(boxes);
    return {
        format: "jumbf",
        box_count: state.count,
        truncated: state.count >= state.maxBoxes,
        labels: Array.from(new Set(labels)),
        boxes,
        decoded_payloads: decodedPayloads,
    };
}

/** Recursively parses JUMBF boxes. */
function parseJumbfBoxes(bytes, start, end, path, depth, state) {
    const boxes = [];
    let off = start;

    while (off + 8 <= end && state.count < state.maxBoxes) {
        const size32 = u32be(bytes, off);
        const type = ascii4(bytes, off + 4);
        let headerSize = 8;
        let size = size32;

        if (!/^[A-Za-z0-9 _-]{4}$/.test(type)) break;
        if (size32 === 1) {
            if (off + 16 > end) break;
            size = Number(u64be(bytes, off + 8));
            headerSize = 16;
        } else if (size32 === 0) {
            size = end - off;
        }
        if (size < headerSize || off + size > end) break;

        const dataOff = off + headerSize;
        const boxEnd = off + size;
        const boxPath = [...path, `${type}[${boxes.length}]`];
        const entry = {
            type,
            type_name: JUMBF_BOX_TYPE_NAMES[type] || null,
            size,
            offset: off,
            data_length: size - headerSize,
            path: boxPath.join("."),
        };
        state.count++;

        const payload = bytes.slice(dataOff, boxEnd);
        if (type === "jumd") {
            entry.description = parseJumbfDescription(payload);
        } else if (type === "json") {
            const text = safeUtf8(payload).replace(/\u0000/g, "").trim();
            const parsed = parseJsonMetadataValue(text);
            entry.payload_type = "json";
            entry.payload_bytes = payload.length;
            entry.decoded = parsed !== null;
            if (parsed !== null) {
                entry.decoded_payload = { json: parsed };
            } else {
                entry.text_length = text.length;
                entry.text_truncated = text.length > 512;
                if (text) entry.decoded_payload = { text, ...decodedTextField(text, "text_decoded") };
            }
        } else if (type === "cbor") {
            const cbor = parseCborPayload(payload);
            entry.payload_type = "cbor";
            entry.payload_bytes = payload.length;
            if (cbor.value !== undefined) {
                entry.decoded = true;
                entry.bytes_read = cbor.bytes_read;
                entry.trailing_bytes = cbor.trailing_bytes;
                entry.decoded_payload = { cbor: cbor.value };
            } else {
                entry.decoded = false;
                entry.warning = cbor.warning;
                entry.data_hex_preview = cbor.hex_preview;
                entry.data_truncated = cbor.truncated;
            }
        } else if (type === "xml " || type === "xml_") {
            const text = safeUtf8(payload).replace(/\u0000/g, "").trim();
            entry.payload_type = type.trim() || "xml";
            entry.payload_bytes = payload.length;
            entry.decoded = !!text;
            entry.text_length = text.length;
            entry.text_truncated = text.length > 512;
            if (text) entry.decoded_payload = { text, ...decodedTextField(text, "text_decoded") };
        } else if (type === "jumb" && depth < 16) {
            entry.children = parseJumbfBoxes(bytes, dataOff, boxEnd, boxPath, depth + 1, state);
            const desc = entry.children.find((child) => child.type === "jumd")?.description;
            if (desc) entry.description = desc;
        } else {
            const text = decodePrintableText(payload);
            if (text !== null) {
                entry.text_preview = text.slice(0, 512);
                Object.assign(entry, decodedTextField(text, "text_decoded"));
            } else {
                entry.data_hex_preview = bytesToHex(payload.slice(0, 64));
            }
            entry.data_truncated = payload.length > 64;
        }

        boxes.push(entry);
        off = boxEnd;
    }

    return boxes;
}

/** Parses a JUMBF Description box. */
function parseJumbfDescription(payload) {
    if (payload.length < 17) return { warning: "JUMBF description is truncated" };
    const contentTypeBytes = payload.slice(0, 16);
    const contentTypeCode = safeUtf8(contentTypeBytes.slice(0, 4)).replace(/\u0000/g, "").trim() || null;
    const toggles = payload[16];
    const labelBytes = readNullTerminated(payload, 17, 0).valueBytes;
    const label = decodeLatin1Trim(labelBytes) || null;
    const contentType = (contentTypeCode && JUMBF_CONTENT_TYPE_NAMES[contentTypeCode]) ||
        decodePrintableText(contentTypeBytes)?.replace(/\u0000/g, "") || null;
    return {
        content_type_uuid: bytesToHex(contentTypeBytes),
        content_type_code: contentTypeCode,
        content_type: contentType,
        toggles,
        label,
        ...decodedTextField(label, "label_decoded"),
    };
}

/** Collects decoded JSON/CBOR/XML payloads and labels from a parsed JUMBF tree. */
function collectJumbfPayloads(boxes, labelStack, decodedPayloads, labels) {
    for (const box of boxes) {
        const nextLabels = [...labelStack];
        if (box.description?.label) {
            nextLabels.push(box.description.label);
            labels.push(box.description.label);
        }

        if (box.decoded_payload) {
            decodedPayloads.push({
                path: box.path,
                type: box.type,
                label: nextLabels[nextLabels.length - 1] || null,
                ...box.decoded_payload,
            });
        }

        if (box.children) collectJumbfPayloads(box.children, nextLabels, decodedPayloads, labels);
    }
}

/** Removes temporary decoded payload bodies from the structural JUMBF tree. */
function stripJumbfDecodedPayloads(boxes) {
    for (const box of boxes) {
        delete box.decoded_payload;
        if (box.children) stripJumbfDecodedPayloads(box.children);
    }
}

/** Decodes a CBOR payload into JSON-compatible values. */
function parseCborPayload(bytes) {
    const failure = (warning) => ({
        warning,
        byte_length: bytes.length,
        hex_preview: bytesToHex(bytes.slice(0, 128)),
        truncated: bytes.length > 128,
    });
    return withDecodeBudget(bytes.length, () => {
        try {
            const state = { count: 0, maxItems: 10000 };
            const decoded = readCborValue(bytes, 0, 0, state);
            return {
                value: unwrapJsonValue(decoded.value, 0),
                bytes_read: decoded.offset,
                trailing_bytes: Math.max(0, bytes.length - decoded.offset),
            };
        } catch (e) {
            return failure(String(e?.message || e));
        }
    }, () => failure(DECODE_LIMIT_WARNING));
}

/** Reads one CBOR value. */
function readCborValue(bytes, offset, depth, state) {
    if (offset >= bytes.length) throw new Error("CBOR value is truncated");
    if (depth > 64 || state.count++ > state.maxItems) throw new Error("CBOR nesting/item limit exceeded");

    const initial = bytes[offset++];
    const major = initial >> 5;
    const additional = initial & 0x1f;
    if (major === 7) return readCborSimple(bytes, offset, additional);

    const len = readCborLength(bytes, offset, additional);
    offset = len.offset;

    if (major === 0) return { value: cborIntValue(len.value), offset };
    if (major === 1) return { value: cborNegativeValue(len.value), offset };

    if (major === 2) {
        if (len.indefinite) return readIndefiniteCborBytes(bytes, offset, depth, state);
        if (offset + Number(len.value) > bytes.length) throw new Error("CBOR byte string is truncated");
        const data = bytes.slice(offset, offset + Number(len.value));
        return { value: summarizeCborBytes(data), offset: offset + Number(len.value) };
    }

    if (major === 3) {
        if (len.indefinite) return readIndefiniteCborText(bytes, offset, depth, state);
        if (offset + Number(len.value) > bytes.length) throw new Error("CBOR text string is truncated");
        const text = safeUtf8(bytes.slice(offset, offset + Number(len.value)));
        return { value: text, offset: offset + Number(len.value) };
    }

    if (major === 4) return readCborArray(bytes, offset, len, depth, state);
    if (major === 5) return readCborMap(bytes, offset, len, depth, state);
    if (major === 6) {
        const tagged = readCborValue(bytes, offset, depth + 1, state);
        return { value: { tag: cborIntValue(len.value), value: tagged.value }, offset: tagged.offset };
    }

    throw new Error(`Unsupported CBOR major type ${major}`);
}

/** Reads a CBOR length/additional-info field. */
function readCborLength(bytes, offset, additional) {
    if (additional < 24) return { value: BigInt(additional), offset };
    if (additional === 31) return { indefinite: true, value: null, offset };

    const width = additional === 24 ? 1 : additional === 25 ? 2 : additional === 26 ? 4 : additional === 27 ? 8 : 0;
    if (!width) throw new Error(`Unsupported CBOR additional information ${additional}`);
    if (offset + width > bytes.length) throw new Error(`CBOR uint${width * 8} length is truncated`);

    const value = width === 1 ? BigInt(bytes[offset]) :
        width === 2 ? BigInt(u16be(bytes, offset)) :
            width === 4 ? BigInt(u32be(bytes, offset)) : u64be(bytes, offset);
    return { value, offset: offset + width };
}

/** Converts a CBOR unsigned integer to a JSON-safe value. */
function cborIntValue(value) {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

/** Converts a CBOR negative integer to a JSON-safe value. */
function cborNegativeValue(value) {
    const result = -1n - value;
    return result >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(result) : result.toString();
}

/** Reads a CBOR array. */
function readCborArray(bytes, offset, len, depth, state) {
    const arr = [];
    if (len.indefinite) {
        while (offset < bytes.length && bytes[offset] !== 0xff) {
            const item = readCborValue(bytes, offset, depth + 1, state);
            arr.push(item.value);
            offset = item.offset;
        }
        if (offset >= bytes.length) throw new Error("CBOR indefinite array missing break");
        return { value: arr, offset: offset + 1 };
    }

    for (let i = 0; i < Number(len.value); i++) {
        const item = readCborValue(bytes, offset, depth + 1, state);
        arr.push(item.value);
        offset = item.offset;
    }
    return { value: arr, offset };
}

/** Reads a CBOR map. */
function readCborMap(bytes, offset, len, depth, state) {
    const obj = {};
    const count = len.indefinite ? null : Number(len.value);
    let i = 0;
    while (count === null ? offset < bytes.length && bytes[offset] !== 0xff : i < count) {
        const key = readCborValue(bytes, offset, depth + 1, state);
        const val = readCborValue(bytes, key.offset, depth + 1, state);
        const mapKey = typeof key.value === "string" ? key.value : JSON.stringify(key.value);
        obj[mapKey] = val.value;
        offset = val.offset;
        i++;
    }
    if (count === null) {
        if (offset >= bytes.length) throw new Error("CBOR indefinite map missing break");
        offset++;
    }
    return { value: obj, offset };
}

/** Reads CBOR simple values and floats. */
function readCborSimple(bytes, offset, additional) {
    if (additional === 20) return { value: false, offset };
    if (additional === 21) return { value: true, offset };
    if (additional === 22) return { value: null, offset };
    if (additional === 23) return { value: undefined, offset };
    if (additional === 24) {
        if (offset + 1 > bytes.length) throw new Error("CBOR simple value is truncated");
        return { value: { simple: bytes[offset] }, offset: offset + 1 };
    }
    if (additional === 25) {
        if (offset + 2 > bytes.length) throw new Error("CBOR float16 is truncated");
        return { value: { float16_hex: bytesToHex(bytes.slice(offset, offset + 2)) }, offset: offset + 2 };
    }
    if (additional === 26 || additional === 27) {
        const width = additional === 26 ? 4 : 8;
        if (offset + width > bytes.length) throw new Error(`CBOR float${width * 8} is truncated`);
        const view = new DataView(bytes.buffer, bytes.byteOffset + offset, width);
        return { value: width === 4 ? view.getFloat32(0, false) : view.getFloat64(0, false), offset: offset + width };
    }
    if (additional === 31) throw new Error("Unexpected CBOR break");
    return { value: { simple: additional }, offset };
}

/** Summarizes CBOR byte strings without retaining large binary blobs. */
function summarizeCborBytes(data) {
    const text = decodePrintableText(data);
    const summary = {
        type: "bytes",
        byte_length: data.length,
    };
    if (text !== null) {
        summary.text = text;
        const json = parseJsonMetadataValue(text);
        if (json !== null) summary.json = json;
        const encoded = decodeEncodedTextValue(text);
        if (encoded) summary.text_decoded = encoded;
        return summary;
    }

    if (data.length <= 256) {
        summary.hex = bytesToHex(data);
        summary.base64 = bytesToBase64(data);
        summary.truncated = false;
    } else {
        summary.hex_preview = bytesToHex(data.slice(0, 64));
        summary.base64_preview = bytesToBase64(data.slice(0, 64));
        summary.truncated = true;
    }

    const formatHint = detectBinaryFormat(data);
    if (formatHint) summary.format_hint = formatHint;

    const nested = decodeNestedCborBytes(data);
    if (nested) {
        summary.decoded_cbor = nested.value;
        summary.decoded_cbor_bytes_read = nested.bytes_read;
    }
    return summary;
}

/** Returns a conservative binary format hint for opaque byte strings. */
function detectBinaryFormat(data) {
    if (data.length >= 2 && data[0] === 0x30) return "ASN.1 DER sequence";
    if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "PNG";
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "JPEG";
    if (data.length >= 6 && (ascii4(data, 0) === "GIF8")) return "GIF";
    if (data.length >= 12 && ascii4(data, 0) === "RIFF" && ascii4(data, 8) === "WEBP") return "WebP";
    if (data.length >= 8 && ascii4(data, 4) === "ftyp") return "ISO BMFF";
    if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return "EBML";
    if (data.length >= 12 && ascii4(data, 0) === "RIFF") return `RIFF ${ascii4(data, 8)}`.trim();
    if (data.length >= 4 && (ascii4(data, 0) === "II*\x00" || ascii4(data, 0) === "MM\x00*")) return "TIFF";
    return null;
}

/** Decodes byte strings that themselves contain a complete nested CBOR map/array/tag. */
function decodeNestedCborBytes(data) {
    if (!data.length || data.length > 8192) return null;
    const major = data[0] >> 5;
    if (major !== 4 && major !== 5 && major !== 6) return null;

    const decoded = parseCborPayload(data);
    if (decoded.value === undefined || decoded.trailing_bytes !== 0) return null;
    if (!decoded.value || typeof decoded.value !== "object") return null;
    return {
        value: decoded.value,
        bytes_read: decoded.bytes_read,
    };
}

/** Reads an indefinite-length CBOR byte string. */
function readIndefiniteCborBytes(bytes, offset, depth, state) {
    const chunks = [];
    while (offset < bytes.length && bytes[offset] !== 0xff) {
        const chunk = readCborValue(bytes, offset, depth + 1, state);
        if (!chunk.value || chunk.value.type !== "bytes") throw new Error("Invalid CBOR byte string chunk");
        chunks.push(chunk.value);
        offset = chunk.offset;
    }
    if (offset >= bytes.length) throw new Error("CBOR indefinite byte string missing break");
    return { value: { type: "bytes", chunks }, offset: offset + 1 };
}

/** Reads an indefinite-length CBOR text string. */
function readIndefiniteCborText(bytes, offset, depth, state) {
    let text = "";
    while (offset < bytes.length && bytes[offset] !== 0xff) {
        const chunk = readCborValue(bytes, offset, depth + 1, state);
        if (typeof chunk.value !== "string") throw new Error("Invalid CBOR text string chunk");
        text += chunk.value;
        offset = chunk.offset;
    }
    if (offset >= bytes.length) throw new Error("CBOR indefinite text string missing break");
    return { value: text, offset: offset + 1 };
}

/** Recursively parses MP4 atoms, including nested metadata containers. */
function parseMp4Atoms(b, start, end, path, depth, state) {
    const atoms = [];
    let off = start;

    while (off + 8 <= end && state.count < 2000) {
        const size32 = u32be(b, off);
        const type = ascii4(b, off + 4);
        let headerSize = 8;
        let size = size32;

        if (size32 === 1) {
            if (off + 16 > end) break;
            size = Number(u64be(b, off + 8));
            headerSize = 16;
        } else if (size32 === 0) {
            size = end - off;
        }

        if (size < headerSize) break;

        const dataOff = off + headerSize;
        const declaredEnd = off + size;
        const atomEnd = Math.min(declaredEnd, end);
        const truncated = declaredEnd > end;
        const atomPath = [...path, type];
        const atomBase = {
            type,
            size,
            offset: off,
            data_offset: dataOff,
            depth,
            path: atomPath.join("."),
            ...(truncated ? { truncated: true, available_size: atomEnd - off } : {}),
        };
        const atom = { ...atomBase };
        atoms.push(atom);
        state.flat.push(atomBase);
        state.count++;

        const childStart = mp4ChildStart(type, dataOff, path);
        if (childStart !== null && childStart + 8 <= atomEnd)
            atom.children = parseMp4Atoms(b, childStart, atomEnd, atomPath, depth + 1, state);

        off = atomEnd;
    }

    return atoms;
}

/** Returns the first child atom offset for MP4 container atoms, or null for leaves. */
function mp4ChildStart(type, dataOff, parentPath) {
    if (type === "meta") return dataOff + 4;
    if (parentPath[parentPath.length - 1] === "ilst") return dataOff;
    if (MP4_CONTAINER_ATOMS.has(type)) return dataOff;
    return null;
}

/** Extracts mdta key tables from MP4 meta/keys atoms. */
function parseMp4KeyTable(b, atoms) {
    const keys = [];
    for (const atom of findAtoms(atoms, "keys")) {
        const end = mp4AtomEnd(atom);
        if (atom.data_offset + 8 > end) continue;
        const count = u32be(b, atom.data_offset + 4);
        let off = atom.data_offset + 8;
        for (let i = 1; i <= count && off + 8 <= end && keys.length < 10000; i++) {
            const size = u32be(b, off);
            if (size < 8 || off + size > end) break;
            const namespace = ascii4(b, off + 4);
            const key = safeUtf8(b.slice(off + 8, off + size)).replace(/\u0000/g, "").trim();
            keys[i] = { index: i, namespace, key };
            off += size;
        }
    }
    return keys.filter(Boolean);
}

/** Extracts standalone MP4 metadata/provenance payload atoms such as uuid, XMP_ and xml. */
function parseMp4MetadataPayloads(b, flatAtoms) {
    const payloads = [];
    for (const atom of flatAtoms) {
        if (!["uuid", "XMP_", "xmp ", "xml ", "c2pa"].includes(atom.type)) continue;
        const atomEnd = mp4AtomEnd(atom);
        let contentOff = atom.data_offset;
        const entry = {
            type: atom.type,
            path: atom.path,
            offset: atom.offset,
            byte_length: Math.max(0, atomEnd - contentOff),
        };
        if (atom.type === "uuid" && contentOff + 16 <= atomEnd) {
            entry.uuid = bytesToHex(b.slice(contentOff, contentOff + 16));
            contentOff += 16;
            if (entry.uuid === C2PA_BMFF_UUID) {
                const c2pa = readC2paUuidHeader(b, contentOff, atomEnd);
                entry.content_type = C2PA_CONTENT_TYPE;
                entry.c2pa_purpose = c2pa.purpose;
                contentOff = c2pa.next;
            }
            entry.byte_length = Math.max(0, atomEnd - contentOff);
        }
        const payload = b.slice(contentOff, atomEnd);
        const text = decodePrintableText(payload);
        if (text !== null) {
            entry.text = text.length > 8192 ? `${text.slice(0, 8192)}...` : text;
            Object.assign(entry, decodedTextField(text, "text_decoded"));
            const parsed = parseJsonMetadataValue(text);
            if (parsed !== null) entry.text_json = parsed;
            if (/xmp|xml/i.test(atom.type) || /^<\?xpacket|<x:xmpmeta/i.test(text))
                entry.content_type = "application/xml";
        }
        Object.assign(entry, decodeEmbeddedObjectMetadata(payload, entry.content_type));
        if (!entry.object_jumbf) Object.assign(entry, decodeBinaryPayload(payload, "payload"));
        payloads.push(entry);
    }
    return payloads;
}

/** Finds all atoms with a given type. */
function findAtoms(atoms, type, out = []) {
    for (const atom of atoms || []) {
        if (atom.type === type) out.push(atom);
        if (atom.children) findAtoms(atom.children, type, out);
    }
    return out;
}

/** Extracts old QuickTime udta text atoms such as ©nam and ©xyz. */
function parseMp4UdtaTextItems(b, atoms) {
    const items = [];
    for (const udta of findAtoms(atoms, "udta")) {
        for (const child of udta.children || []) {
            if (child.type === "meta" || child.children?.length) continue;
            if (!MP4_TO_COMMON[child.type] && !/^[\xa9A-Za-z0-9 _-]{4}$/.test(child.type)) continue;
            const value = decodeQuickTimeUdtaText(b.slice(child.data_offset, mp4AtomEnd(child)));
            if (!value) continue;
            const parsed = parseJsonMetadataValue(value);
            const encoded = decodeEncodedTextValue(value);
            const location = parseIso6709Location(value);
            items.push({
                key: child.type,
                atom_type: child.type,
                source_type: "udta",
                value,
                ...(parsed !== null ? { value_json: parsed } : {}),
                ...(encoded ? { value_decoded: encoded } : {}),
                ...(location ? { location } : {}),
                offset: child.offset,
                size: child.size,
            });
        }
    }
    return items;
}

/** Decodes common QuickTime user-data text payload layouts. */
function decodeQuickTimeUdtaText(bytes) {
    if (!bytes?.length) return null;
    if (bytes.length >= 4) {
        const len = u16be(bytes, 0);
        if (len > 0 && len + 4 <= bytes.length)
            return safeUtf8(bytes.slice(4, 4 + len)).replace(/\u0000/g, "").trim() || null;
        if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0)
            return safeUtf8(bytes.slice(4)).replace(/\u0000/g, "").trim() || null;
    }
    return decodePrintableText(bytes);
}

/** Extracts iTunes/mdta-style MP4 metadata item atoms from all ilst containers. */
function parseMp4IlstItems(b, atoms, keyTable = []) {
    const items = [];
    const keys = new Map(keyTable.map((item) => [item.index, item]));

    const walk = (atom) => {
        if (atom.type === "ilst" && atom.children) {
            for (const child of atom.children) {
                const item = parseMp4IlstItem(b, child, keys);
                if (item) items.push(item);
            }
        }
        for (const child of (atom.children || [])) walk(child);
    };

    for (const atom of atoms) walk(atom);
    return items;
}

/** Parses one child of an MP4 ilst atom, including freeform ---- metadata. */
function parseMp4IlstItem(b, itemAtom, keyTable) {
    const children = itemAtom.children || [];
    const dataAtoms = children.filter((child) => child.type === "data");
    const mean = parseMp4TextChild(b, children.find((child) => child.type === "mean"));
    const name = parseMp4TextChild(b, children.find((child) => child.type === "name"));
    const values = dataAtoms.map((atom) => parseMp4DataAtom(b, atom, itemAtom.type));
    if (!values.length && !mean && !name) return null;

    const firstValue = values.find((value) => value.value !== null && value.value !== undefined);
    const keyIndex = /^[\x00-\x1f]/.test(itemAtom.type) ? u32be(b, itemAtom.offset + 4) : null;
    const keyEntry = keyIndex ? keyTable.get(keyIndex) : null;
    const key = itemAtom.type === "----" && name ? name : keyEntry?.key || itemAtom.type;
    const gapless = key === "iTunSMPB" && typeof firstValue?.value === "string" ? parseItunSmpb(firstValue.value) : null;
    const location = typeof firstValue?.value === "string" ? parseIso6709Location(firstValue.value) : null;

    return {
        key,
        atom_type: itemAtom.type,
        source_type: "ilst",
        ...(keyEntry ? { key_index: keyEntry.index, key_namespace: keyEntry.namespace } : {}),
        mean: mean || null,
        ...decodedTextField(mean, "mean_decoded"),
        name: name || null,
        ...decodedTextField(name, "name_decoded"),
        values,
        value: firstValue ? firstValue.value : null,
        ...(gapless ? { itunes_gapless: gapless } : {}),
        ...(location ? { location } : {}),
        offset: itemAtom.offset,
        size: itemAtom.size,
    };
}

/** Parses mean/name children in MP4 freeform metadata atoms. */
function parseMp4TextChild(b, atom) {
    if (!atom) return null;
    const end = mp4AtomEnd(atom);
    const start = atom.data_offset + 4 <= end ? atom.data_offset + 4 : atom.data_offset;
    return safeUtf8(b.slice(start, end)).replace(/\u0000/g, "").trim() || null;
}

/** Parses the payload of an MP4 data atom. */
function parseMp4DataAtom(b, atom, parentType) {
    const end = mp4AtomEnd(atom);
    if (atom.data_offset + 8 > end) {
        return {
            data_type: null,
            locale: null,
            value: null,
        };
    }

    const dataType = u32be(b, atom.data_offset);
    const locale = u32be(b, atom.data_offset + 4);
    const valueOff = atom.data_offset + 8;
    const valueBytes = b.slice(valueOff, end);

    const value = decodeMp4DataValue(parentType, dataType, valueBytes);
    const encoded = typeof value === "string" ? decodeEncodedTextValue(value) : null;
    const parsed = typeof value === "string" ? parseJsonMetadataValue(value) : null;
    const contentType = mp4DataContentType(dataType);
    const embeddedMetadata = contentType ? decodeImageMetadata(valueBytes, contentType) : null;
    return {
        data_type: dataType,
        data_type_name: mp4DataTypeName(dataType),
        locale,
        data_length: valueBytes.length,
        value,
        ...(parsed !== null ? { value_json: parsed } : {}),
        ...(encoded ? { value_decoded: encoded } : {}),
        ...(embeddedMetadata ? { embedded_metadata: embeddedMetadata } : {}),
    };
}

/** Decodes common MP4 metadata payload value types. */
function decodeMp4DataValue(parentType, dataType, valueBytes) {
    if (parentType === "trkn" || parentType === "disk") {
        if (valueBytes.length >= 6)
            return `${u16be(valueBytes, 2)}${u16be(valueBytes, 4) ? `/${u16be(valueBytes, 4)}` : ""}`;
    }

    if (dataType === 1)
        return safeUtf8(valueBytes).replace(/\u0000/g, "").trim();
    if (dataType === 2)
        return decodeMp4Utf16(valueBytes);
    if (dataType === 21 || ["tmpo", "cpil", "rtng", "stik", "gnre"].includes(parentType))
        return decodeMp4Integer(valueBytes);
    if (dataType === 13) return `(JPEG image, ${valueBytes.length} bytes)`;
    if (dataType === 14) return `(PNG image, ${valueBytes.length} bytes)`;

    const text = decodePrintableText(valueBytes);
    if (text !== null) return text;
    return `(${valueBytes.length} bytes)`;
}

/** Decodes BOM-aware MP4 UTF-16 text, defaulting to big-endian when no BOM is present. */
function decodeMp4Utf16(valueBytes) {
    let encoding = "utf-16be";
    let start = 0;
    if (valueBytes.length >= 2 && valueBytes[0] === 0xff && valueBytes[1] === 0xfe) {
        encoding = "utf-16le";
        start = 2;
    } else if (valueBytes.length >= 2 && valueBytes[0] === 0xfe && valueBytes[1] === 0xff) {
        start = 2;
    }

    try {
        return new TextDecoder(encoding).decode(valueBytes.slice(start)).replace(/\u0000/g, "").trim();
    } catch {
        return decodeText(valueBytes, 1).replace(/\u0000/g, "").trim();
    }
}

/** Names common MP4 ilst data atom type indicators. */
function mp4DataTypeName(dataType) {
    return {
        1: "UTF-8 text",
        2: "UTF-16 text",
        13: "JPEG image",
        14: "PNG image",
        21: "Signed integer",
    }[dataType] || null;
}

/** Maps MP4 cover-art data types to MIME types. */
function mp4DataContentType(dataType) {
    return {
        13: "image/jpeg",
        14: "image/png",
    }[dataType] || null;
}

/** Parses the iTunSMPB gapless playback tuple. */
function parseItunSmpb(value) {
    const fields = String(value).trim().split(/\s+/).filter((part) => /^[0-9a-fA-F]+$/.test(part));
    if (fields.length < 3) return null;
    return {
        flags: hexInt(fields[0]),
        encoder_delay_samples: hexInt(fields[1]),
        end_padding_samples: hexInt(fields[2]),
        ...(fields[3] ? { original_sample_count: hexInt(fields[3]) } : {}),
    };
}

/** Converts a hex integer to a JSON-safe number or string. */
function hexInt(hex) {
    if (hex.length > 32) return `0x${hex.slice(0, 32)}...`;
    const value = BigInt(`0x${hex}`);
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

/** Parses ISO 6709 location strings used by QuickTime/iOS metadata. */
function parseIso6709Location(value) {
    if (typeof value !== "string") return null;
    const match = /^\s*([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:([+-]\d+(?:\.\d+)?))?\/?\s*$/.exec(value);
    if (!match) return null;
    const latitude = Number(match[1]);
    const longitude = Number(match[2]);
    const altitude = match[3] !== undefined ? Number(match[3]) : null;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
        return null;
    return {
        format: "ISO6709",
        latitude,
        longitude,
        ...(altitude !== null && Number.isFinite(altitude) ? { altitude_meters: altitude } : {}),
        coordinates: `${latitude}, ${longitude}`,
    };
}

/** Decodes a big-endian MP4 integer payload. */
function decodeMp4Integer(valueBytes) {
    let value = 0;
    for (const byte of valueBytes) value = value * 256 + byte;
    return value;
}

/** @returns {number} Unsigned 16-bit big-endian read. */
function u16be(bytes, off) {
    return (bytes[off] << 8) | bytes[off + 1];
}

/** @returns {number} Signed 16-bit big-endian read. */
function s16be(bytes, off) {
    const value = u16be(bytes, off);
    return value & 0x8000 ? value - 0x10000 : value;
}

/** @returns {BigInt} Unsigned 64-bit big-endian read. */
function u64be(bytes, off) {
    return (BigInt(u32be(bytes, off)) << 32n) | BigInt(u32be(bytes, off + 4));
}

/** Finds the last APETAGEX marker in the final 32 KB, which is the footer of a well-formed tag. */
function findApeMarker(b) {
    for (let i = b.length - 8; i >= Math.max(0, b.length - 32768); i--)
        if (b[i] === 0x41 && ascii4(b, i) === "APET" && ascii4(b, i + 4) === "AGEX") return i;
    return -1;
}

/** Describes a binary APEv2 item without retaining its bytes. */
function parseApeBinaryValue(key, bytes) {
    // Cover art is stored as a null-terminated filename followed by the image
    const nameEnd = /^cover art/i.test(key) ? bytes.indexOf(0) : -1;
    const payload = bytes.slice(nameEnd + 1);
    const contentType = IMAGE_FORMAT_MIME[detectBinaryFormat(payload)] || null;
    const imageMetadata = contentType ? decodeImageMetadata(payload, contentType) : null;
    return {
        value: `(binary, ${payload.length} bytes)`,
        binary: true,
        data_length: payload.length,
        filename: nameEnd > 0 ? safeUtf8(bytes.slice(0, nameEnd)) : null,
        content_type: contentType,
        ...(imageMetadata ? { image_metadata: imageMetadata } : {}),
        ...(contentType ? {} : decodeBinaryPayload(payload, "data")),
    };
}

/** Best-effort APEv2 tag parser scanning the last 32 KB. */
function parseApeV2BestEffort(b) {
    const idx = findApeMarker(b);
    if (idx < 0) return null;
    if (idx + 32 > b.length) return { present: true, warning: "APETAGEX found but footer truncated." };

    const ver = u32le(b, idx + 8), size = u32le(b, idx + 12);
    const count = u32le(b, idx + 16), flags = u32le(b, idx + 20);

    // The size covers the items and footer but not the optional header
    const isHeader = (flags & 0x20000000) !== 0;
    let off = isHeader ? idx + 32 : idx + 32 - size;
    if (size < 32 || off < 0)
        return { present: true, version: ver, size, count, flags, warning: "APEv2 bounds invalid (non-standard placement)." };

    const items = [];
    const end = isHeader ? Math.min(b.length, idx + size) : idx;
    while (off + 8 < end && items.length < 5000) {
        const valueSize = u32le(b, off), itemFlags = u32le(b, off + 4);
        off += 8;
        let keyEnd = off;
        while (keyEnd < end && b[keyEnd] !== 0x00) keyEnd++;
        const key = decodeLatin1Trim(b.slice(off, keyEnd));
        off = keyEnd + 1;
        if (!key || off + valueSize > end) break;
        const valueBytes = b.slice(off, off + valueSize);
        off += valueSize;
        if (((itemFlags >> 1) & 0x03) === 1) {
            items.push({ key, ...parseApeBinaryValue(key, valueBytes), flags: itemFlags });
            continue;
        }
        const value = joinNullSeparated(safeUtf8(valueBytes));
        const parsed = parseJsonMetadataValue(value);
        items.push({
            key,
            ...decodedTextField(key, "key_decoded"),
            value,
            ...(parsed !== null ? { value_json: parsed } : {}),
            ...decodedTextField(value, "value_decoded"),
            flags: itemFlags,
        });
    }

    return { present: true, version: ver, size, count, flags, items };
}

/**
 * Enumerates RIFF-style chunks (id + LE32 size) within a byte range, padding to even.
 * RF64/BW64 chunks sized 0xFFFFFFFF take their real size from the preceding ds64 chunk.
 */
function enumerateChunks(b, start, end, maxCount) {
    const chunks = [];
    let off = start;
    let ds64 = null;
    while (off + 8 <= end && chunks.length < maxCount) {
        const id = ascii4(b, off);
        let size = u32le(b, off + 4);
        const dataOff = off + 8;
        if (id === "ds64" && !ds64) ds64 = parseDs64(b, dataOff, Math.min(size, end - dataOff));
        if (size === 0xffffffff && ds64)
            size = (id === "data" ? ds64.data_size : ds64.table.find((entry) => entry.id === id)?.size) ?? size;
        if (dataOff + size > end) {
            // Skip trailing bytes that do not look like a chunk header
            if (/^[\x20-\x7e]{4}$/.test(id))
                chunks.push({ id, size: end - dataOff, declared_size: size, truncated: true, dataOff });
            break;
        }
        chunks.push({ id, size, dataOff });
        off = dataOff + size + (size % 2);
    }
    return chunks;
}

/** Parses a BWF bext chunk. */
function parseBext(b, off, size) {
    const slice = b.slice(off, off + size);
    const timeRefLow = slice.length >= 342 ? u32le(slice, 338) : 0;
    const timeRefHigh = slice.length >= 346 ? u32le(slice, 342) : 0;
    const bext = {
        description: decodeLatin1Trim(slice.slice(0, 256)) || null,
        originator: decodeLatin1Trim(slice.slice(256, 288)) || null,
        originator_reference: decodeLatin1Trim(slice.slice(288, 320)) || null,
        origination_date: decodeLatin1Trim(slice.slice(320, 330)) || null,
        origination_time: decodeLatin1Trim(slice.slice(330, 338)) || null,
        time_reference_samples: ((BigInt(timeRefHigh) << 32n) | BigInt(timeRefLow)).toString(),
    };
    if (slice.length >= 348) bext.version = u16le(slice, 346);
    const umid = slice.length >= 412 ? bytesToHex(slice.slice(348, 412)) : "";
    if (umid && !/^0+$/.test(umid)) bext.umid = umid;
    if (slice.length >= 422) {
        bext.loudness = {
            value_lufs: s16le(slice, 412) / 100,
            range_lu: s16le(slice, 414) / 100,
            max_true_peak_dbtp: s16le(slice, 416) / 100,
            max_momentary_lufs: s16le(slice, 418) / 100,
            max_short_term_lufs: s16le(slice, 420) / 100,
        };
    }
    if (slice.length > 602) {
        bext.coding_history = safeUtf8(slice.slice(602)).replace(/\u0000/g, "").trim() || null;
        Object.assign(bext, decodedTextField(bext.coding_history, "coding_history_decoded"));
    }
    for (const field of ["description", "originator", "originator_reference", "origination_date", "origination_time"])
        Object.assign(bext, decodedTextField(bext[field], `${field}_decoded`));
    return bext;
}

/** @returns {number} Signed 16-bit little-endian read. */
function s16le(bytes, off) {
    const value = u16le(bytes, off);
    return value & 0x8000 ? value - 0x10000 : value;
}

const FLAC_TYPE_NAMES = { 0: "STREAMINFO", 1: "PADDING", 2: "APPLICATION", 3: "SEEKTABLE", 4: "VORBIS_COMMENT", 5: "CUESHEET", 6: "PICTURE" };

/** Parses FLAC metadata blocks following the "fLaC" marker. */
function parseFlacMetaBlocks(b, start) {
    const blocks = [];
    let off = start;
    while (off + 4 <= b.length && blocks.length < 10000) {
        const blockOffset = off;
        const header = b[off];
        const isLast = (header & 0x80) !== 0;
        const type = header & 0x7f;
        const len = (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3];
        off += 4;
        if (off + len > b.length) break;
        blocks.push({
            type,
            typeName: FLAC_TYPE_NAMES[type] || `TYPE_${type}`,
            length: len,
            offset: blockOffset,
            isLast,
            data: b.slice(off, off + len),
        });
        off += len;
        if (isLast) break;
    }
    return blocks;
}

/** Parses FLAC STREAMINFO technical metadata. */
function parseFlacStreamInfo(data) {
    if (data.length < 34) return { warning: "STREAMINFO block truncated" };
    return {
        min_block_size: u16be(data, 0),
        max_block_size: u16be(data, 2),
        min_frame_size: (data[4] << 16) | (data[5] << 8) | data[6],
        max_frame_size: (data[7] << 16) | (data[8] << 8) | data[9],
        sample_rate: (data[10] << 12) | (data[11] << 4) | (data[12] >> 4),
        channels: ((data[12] >> 1) & 0x07) + 1,
        bits_per_sample: (((data[12] & 0x01) << 4) | (data[13] >> 4)) + 1,
        total_samples: ((BigInt(data[13] & 0x0f) << 32n) | BigInt(u32be(data, 14))).toString(),
        md5_signature: bytesToHex(data.slice(18, 34)),
    };
}

/** Parses a Vorbis Comment block (used by FLAC and OGG). */
function parseVorbisComment(buf, maxTextBytes = 1024 * 512) {
    let off = 0;
    const vendorLen = u32le(buf, off); off += 4;
    if (off + vendorLen > buf.length) return { vendor: null, comments: [], warning: "vendor_len out of bounds" };
    const vendor = safeUtf8(buf.slice(off, off + vendorLen)); off += vendorLen;
    const count = u32le(buf, off); off += 4;

    const comments = [];
    for (let i = 0; i < count && off + 4 <= buf.length && comments.length < 20000; i++) {
        const l = u32le(buf, off); off += 4;
        if (off + l > buf.length) break;
        const s = safeUtf8(buf.slice(off, off + l)); off += l;
        const eq = s.indexOf("=");
        if (eq > 0) {
            const key = s.slice(0, eq).toUpperCase();
            const value = s.slice(eq + 1);
            const encoded = decodeEncodedTextValue(value);
            const parsed = parseJsonMetadataValue(value);
            const comment = {
                key,
                value,
                ...(parsed !== null ? { value_json: parsed } : {}),
                ...(encoded ? { value_decoded: encoded } : {}),
            };
            if (key === "METADATA_BLOCK_PICTURE") {
                const pictureBytes = decodeBase64String(value);
                if (pictureBytes) comment.picture = parseFlacPicture(pictureBytes, maxTextBytes);
            }
            comments.push(comment);
        }
    }
    return { vendor, ...decodedTextField(vendor, "vendor_decoded"), comments };
}

/** Adds embedded entries for Vorbis METADATA_BLOCK_PICTURE comments. */
function addVorbisPictureEmbeds(report, source, vc) {
    for (const comment of vc?.comments || []) {
        if (!comment.picture) continue;
        const pic = comment.picture;
        const embedded = addEmbedded(report, source, pic.mime || null, pic.dataLength, pic.description || "Vorbis picture", null);
        if (pic.image_metadata) embedded.metadata = pic.image_metadata;
    }
}

/** Maps Vorbis Comment fields to the common tags layer. */
function mapVorbisCommon(report, vc) {
    const c = report.tags.common;
    for (const [vk, ck] of Object.entries(VORBIS_TO_COMMON))
        c[ck] = c[ck] || vc.comments?.find((x) => x.key === vk)?.value || null;
}

/** Parses a FLAC PICTURE metadata block (extracts mime, description, data length). */
function parseFlacPicture(data, maxTextBytes) {
    let off = 0;
    const pictureType = u32be(data, off); off += 4;
    const mimeLen = u32be(data, off); off += 4;
    const mime = safeUtf8(data.slice(off, off + Math.min(mimeLen, maxTextBytes))); off += mimeLen;
    const descLen = u32be(data, off); off += 4;
    const description = safeUtf8(data.slice(off, off + Math.min(descLen, maxTextBytes))); off += descLen;
    const width = u32be(data, off); off += 4;
    const height = u32be(data, off); off += 4;
    const depth = u32be(data, off); off += 4;
    const indexedColors = u32be(data, off); off += 4;
    const dataLength = u32be(data, off); off += 4;
    const imageBytes = data.slice(off, Math.min(data.length, off + dataLength));
    const imageMetadata = decodeImageMetadata(imageBytes, mime);
    return {
        pictureType,
        mime,
        ...decodedTextField(mime, "mime_decoded"),
        description,
        ...decodedTextField(description, "description_decoded"),
        width,
        height,
        depth,
        indexedColors,
        dataLength,
        ...(imageMetadata ? { image_metadata: imageMetadata } : {}),
    };
}

/** Parses the ASF Content Description Object fields. */
function parseAsfContentDescription(b, off) {
    const titleLen = u16le(b, off), authorLen = u16le(b, off + 2);
    const copyrightLen = u16le(b, off + 4), descLen = u16le(b, off + 6), ratingLen = u16le(b, off + 8);
    let pos = off + 10;
    const title = decodeUtf16LE(b, pos, titleLen); pos += titleLen;
    const author = decodeUtf16LE(b, pos, authorLen); pos += authorLen;
    const copyright = decodeUtf16LE(b, pos, copyrightLen); pos += copyrightLen;
    const description = decodeUtf16LE(b, pos, descLen); pos += descLen;
    const rating = decodeUtf16LE(b, pos, ratingLen);
    return {
        title,
        ...decodedTextField(title, "title_decoded"),
        author,
        ...decodedTextField(author, "author_decoded"),
        copyright,
        ...decodedTextField(copyright, "copyright_decoded"),
        description,
        ...decodedTextField(description, "description_decoded"),
        rating,
        ...decodedTextField(rating, "rating_decoded"),
    };
}

/** Parses the ASF Extended Content Description Object descriptors. */
function parseAsfExtContentDescription(b, off, end) {
    const count = u16le(b, off);
    let pos = off + 2;
    const descriptors = [];
    for (let i = 0; i < count && pos + 6 <= end && descriptors.length < 5000; i++) {
        const nameLen = u16le(b, pos); pos += 2;
        if (pos + nameLen > end) break;
        const name = decodeUtf16LE(b, pos, nameLen); pos += nameLen;
        const valueType = u16le(b, pos); pos += 2;
        const valueLen = u16le(b, pos); pos += 2;
        if (pos + valueLen > end) break;
        let value;
        if (valueType === 0) value = decodeUtf16LE(b, pos, valueLen);
        else if (valueType === 3) value = u32le(b, pos);
        else if (valueType === 5) value = u16le(b, pos);
        else if (valueType === 2) value = u32le(b, pos) !== 0;
        else value = `(${valueLen} bytes, type ${valueType})`;
        pos += valueLen;
        descriptors.push({
            name,
            ...decodedTextField(name, "name_decoded"),
            value_type: valueType,
            value,
            ...(typeof value === "string" ? (() => {
                const parsed = parseJsonMetadataValue(value);
                return parsed !== null ? { value_json: parsed } : {};
            })() : {}),
            ...(typeof value === "string" ? decodedTextField(value, "value_decoded") : {}),
        });
    }
    return descriptors;
}

/** Parses ASF File Properties Object. */
function parseAsfFileProperties(b, off) {
    const playDuration = u64le(b, off + 40);
    const preroll = u64le(b, off + 56);
    const durationSeconds = playDuration > preroll * 10000n ? Number(playDuration - (preroll * 10000n)) / 10000000 : null;
    return {
        file_id: bytesToGuid(b.slice(off, off + 16)),
        file_size: u64le(b, off + 16).toString(),
        creation_date: asfFiletimeToIso(u64le(b, off + 24)),
        data_packets_count: u64le(b, off + 32).toString(),
        play_duration_100ns: playDuration.toString(),
        send_duration_100ns: u64le(b, off + 48).toString(),
        preroll_ms: Number(preroll),
        flags: u32le(b, off + 64),
        minimum_data_packet_size: u32le(b, off + 68),
        maximum_data_packet_size: u32le(b, off + 72),
        maximum_bitrate: u32le(b, off + 76),
        ...(durationSeconds !== null ? { duration_seconds: durationSeconds } : {}),
    };
}

/** Parses ASF Stream Properties Object. */
function parseAsfStreamProperties(b, off) {
    const streamTypePrefix = bytesToHex(b.slice(off, off + 4));
    const flags = u16le(b, off + 48);
    return {
        stream_type_guid: bytesToGuid(b.slice(off, off + 16)),
        stream_type: ASF_STREAM_TYPE_GUID_PREFIXES[streamTypePrefix] || null,
        error_correction_type_guid: bytesToGuid(b.slice(off + 16, off + 32)),
        time_offset_100ns: u64le(b, off + 32).toString(),
        type_specific_data_length: u32le(b, off + 40),
        error_correction_data_length: u32le(b, off + 44),
        stream_number: flags & 0x7f,
        encrypted: !!(flags & 0x8000),
    };
}

/** Formats a 16-byte ASF GUID stored in little-endian GUID layout. */
function bytesToGuid(bytes) {
    if (!bytes || bytes.length < 16) return null;
    const p1 = bytesToHex(bytes.slice(0, 4).reverse());
    const p2 = bytesToHex(bytes.slice(4, 6).reverse());
    const p3 = bytesToHex(bytes.slice(6, 8).reverse());
    return `${p1}-${p2}-${p3}-${bytesToHex(bytes.slice(8, 10))}-${bytesToHex(bytes.slice(10, 16))}`;
}

/** Converts an ASF/Windows FILETIME to ISO-8601. */
function asfFiletimeToIso(filetime) {
    if (!filetime) return null;
    const unixMillis = Number((filetime - 116444736000000000n) / 10000n);
    const date = new Date(unixMillis);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Parses EBML element headers and selected master children without retaining payloads. */
function parseEbmlElements(b, start, end, depth, path, state) {
    const elements = [];
    let off = start;
    while (off < end && state.count < state.max) {
        const id = readEbmlId(b, off, end);
        if (!id) break;
        const size = readEbmlSize(b, id.next, end);
        if (!size) break;
        const dataOff = size.next;
        const dataEnd = size.value === null ? end : Math.min(end, dataOff + size.value);
        if (dataEnd < dataOff) break;
        const name = EBML_NAMES[id.value] || `0x${id.value.toString(16)}`;
        const childPath = [...path, name];
        const element = {
            id: id.value,
            name,
            size: size.value,
            offset: off,
            data_offset: dataOff,
            depth,
            path: childPath.join("."),
        };
        state.count++;
        if (EBML_MASTER_IDS.has(id.value) && depth < 10)
            element.children = parseEbmlElements(b, dataOff, dataEnd, depth + 1, childPath, state);
        elements.push(element);
        if (size.value === null) break;
        off = dataEnd;
    }
    return elements;
}

/** Reads an EBML variable-length element id. */
function readEbmlId(b, off, end) {
    const width = ebmlVintWidth(b[off]);
    if (!width || width > 4 || off + width > end) return null;
    let value = 0;
    for (let i = 0; i < width; i++) value = (value * 256) + b[off + i];
    return { value, next: off + width };
}

/** Reads an EBML variable-length element size. */
function readEbmlSize(b, off, end) {
    const width = ebmlVintWidth(b[off]);
    if (!width || width > 8 || off + width > end) return null;
    let value = BigInt(b[off] & ((1 << (8 - width)) - 1));
    let unknown = value === BigInt((1 << (8 - width)) - 1);
    for (let i = 1; i < width; i++) {
        value = (value << 8n) | BigInt(b[off + i]);
        unknown = unknown && b[off + i] === 0xff;
    }
    return { value: unknown ? null : Number(value), next: off + width };
}

/** Returns the byte width of an EBML vint marker. */
function ebmlVintWidth(byte) {
    if (byte === undefined || byte === 0) return 0;
    for (let mask = 0x80, width = 1; width <= 8; width++, mask >>= 1)
        if (byte & mask) return width;
    return 0;
}

/** Finds the first EBML element with id in a tree. */
function findEbml(elements, id) {
    for (const element of elements || []) {
        if (element.id === id) return element;
        const found = findEbml(element.children, id);
        if (found) return found;
    }
    return null;
}

/** Returns direct EBML children matching id. */
function ebmlChildren(element, id) {
    return (element?.children || []).filter((child) => child.id === id);
}

/** Returns the first direct EBML child matching id. */
function firstEbmlChild(element, id) {
    return ebmlChildren(element, id)[0] || null;
}

/** Flattens EBML element headers for compact diagnostics. */
function flattenEbmlElements(elements, rows = []) {
    for (const element of elements || []) {
        rows.push({
            name: element.name,
            id: `0x${element.id.toString(16)}`,
            size: element.size,
            offset: element.offset,
            depth: element.depth,
            path: element.path,
        });
        flattenEbmlElements(element.children, rows);
    }
    return rows;
}

/** Parses EBML header fields. */
function parseMatroskaEbmlHeader(b, header) {
    if (!header) return null;
    return {
        version: readEbmlUInt(b, firstEbmlChild(header, 0x4286)),
        read_version: readEbmlUInt(b, firstEbmlChild(header, 0x42f7)),
        max_id_length: readEbmlUInt(b, firstEbmlChild(header, 0x42f2)),
        max_size_length: readEbmlUInt(b, firstEbmlChild(header, 0x42f3)),
        doc_type: readEbmlText(b, firstEbmlChild(header, 0x4282)),
        doc_type_version: readEbmlUInt(b, firstEbmlChild(header, 0x4287)),
        doc_type_read_version: readEbmlUInt(b, firstEbmlChild(header, 0x4285)),
    };
}

/** Parses Matroska Segment Info fields. */
function parseMatroskaInfo(b, info) {
    if (!info) return null;
    const timestampScale = readEbmlUInt(b, firstEbmlChild(info, 0x2ad7b1)) || 1000000;
    const duration = readEbmlFloat(b, firstEbmlChild(info, 0x4489));
    const title = readEbmlText(b, firstEbmlChild(info, 0x7ba9));
    return {
        timestamp_scale: timestampScale,
        segment_uuid: readEbmlHex(b, firstEbmlChild(info, 0x73a4)),
        segment_filename: readEbmlText(b, firstEbmlChild(info, 0x7384)),
        previous_uuid: readEbmlHex(b, firstEbmlChild(info, 0x3cb923)),
        previous_filename: readEbmlText(b, firstEbmlChild(info, 0x3c83ab)),
        next_uuid: readEbmlHex(b, firstEbmlChild(info, 0x3eb923)),
        next_filename: readEbmlText(b, firstEbmlChild(info, 0x3e83bb)),
        segment_family: readEbmlHex(b, firstEbmlChild(info, 0x4444)),
        ...(duration !== null ? { duration, duration_seconds: duration * timestampScale / 1000000000 } : {}),
        title,
        ...decodedTextField(title, "title_decoded"),
        muxing_app: readEbmlText(b, firstEbmlChild(info, 0x4d80)),
        writing_app: readEbmlText(b, firstEbmlChild(info, 0x5741)),
        date_utc: readEbmlDate(b, firstEbmlChild(info, 0x4461)),
    };
}

/** Parses Matroska TrackEntry summaries. */
function parseMatroskaTracks(b, tracks) {
    return ebmlChildren(tracks, 0xae).map((entry) => parseMatroskaTrackEntry(b, entry));
}

/** Parses one Matroska TrackEntry. */
function parseMatroskaTrackEntry(b, entry) {
    const type = readEbmlUInt(b, firstEbmlChild(entry, 0x83));
    const name = readEbmlText(b, firstEbmlChild(entry, 0x536e));
    const codecName = readEbmlText(b, firstEbmlChild(entry, 0x258688));
    const video = firstEbmlChild(entry, 0xe0);
    const audio = firstEbmlChild(entry, 0xe1);
    return {
        number: readEbmlUInt(b, firstEbmlChild(entry, 0xd7)),
        uid: readEbmlUInt(b, firstEbmlChild(entry, 0x73c5)),
        type,
        type_name: MATROSKA_TRACK_TYPES[type] || null,
        codec_id: readEbmlText(b, firstEbmlChild(entry, 0x86)),
        codec_name: codecName,
        ...decodedTextField(codecName, "codec_name_decoded"),
        language: readEbmlText(b, firstEbmlChild(entry, 0x22b59c)),
        language_ietf: readEbmlText(b, firstEbmlChild(entry, 0x22b59d)),
        name,
        ...decodedTextField(name, "name_decoded"),
        ...(video ? { video: parseMatroskaVideo(b, video) } : {}),
        ...(audio ? { audio: parseMatroskaAudio(b, audio) } : {}),
    };
}

/** Parses Matroska video settings. */
function parseMatroskaVideo(b, video) {
    return {
        pixel_width: readEbmlUInt(b, firstEbmlChild(video, 0xb0)),
        pixel_height: readEbmlUInt(b, firstEbmlChild(video, 0xba)),
        display_width: readEbmlUInt(b, firstEbmlChild(video, 0x54b0)),
        display_height: readEbmlUInt(b, firstEbmlChild(video, 0x54ba)),
    };
}

/** Parses Matroska audio settings. */
function parseMatroskaAudio(b, audio) {
    return {
        sampling_frequency: readEbmlFloat(b, firstEbmlChild(audio, 0xb5)),
        output_sampling_frequency: readEbmlFloat(b, firstEbmlChild(audio, 0x78b5)),
        channels: readEbmlUInt(b, firstEbmlChild(audio, 0x9f)),
        bit_depth: readEbmlUInt(b, firstEbmlChild(audio, 0x6264)),
    };
}

/** Parses Matroska tags. */
function parseMatroskaTags(b, tags, maxTextBytes) {
    const rows = [];
    for (const tag of ebmlChildren(tags, 0x7373))
        for (const simple of ebmlChildren(tag, 0x67c8))
            rows.push(parseMatroskaSimpleTag(b, simple, maxTextBytes));
    return rows;
}

/** Parses one SimpleTag, including nested SimpleTag children. */
function parseMatroskaSimpleTag(b, tag, maxTextBytes) {
    const name = readEbmlText(b, firstEbmlChild(tag, 0x45a3));
    const value = readEbmlText(b, firstEbmlChild(tag, 0x4487), maxTextBytes);
    const binary = firstEbmlChild(tag, 0x4485);
    const parsed = parseJsonMetadataValue(value);
    const entry = {
        name,
        ...decodedTextField(name, "name_decoded"),
        value,
        ...(parsed !== null ? { value_json: parsed } : {}),
        ...decodedTextField(value, "value_decoded"),
        language: readEbmlText(b, firstEbmlChild(tag, 0x447a)),
        default: readEbmlUInt(b, firstEbmlChild(tag, 0x4484)),
    };
    if (binary) {
        const bytes = ebmlPayload(b, binary);
        Object.assign(entry, {
            binary_length: bytes.length,
            ...decodeBinaryPayload(bytes, "binary"),
        });
    }
    const children = ebmlChildren(tag, 0x67c8).map((child) => parseMatroskaSimpleTag(b, child, maxTextBytes));
    if (children.length) entry.children = children;
    return entry;
}

/** Flattens nested Matroska tags. */
function flattenMatroskaTags(tags, rows = []) {
    for (const tag of tags || []) {
        rows.push(tag);
        flattenMatroskaTags(tag.children, rows);
    }
    return rows;
}

/** Parses Matroska attachments and records embedded summaries. */
function parseMatroskaAttachments(b, attachments, report) {
    const rows = [];
    for (const file of ebmlChildren(attachments, 0x61a7)) {
        const filename = readEbmlText(b, firstEbmlChild(file, 0x466e));
        const mime = readEbmlText(b, firstEbmlChild(file, 0x4660));
        const description = readEbmlText(b, firstEbmlChild(file, 0x467e));
        const dataEl = firstEbmlChild(file, 0x465c);
        const bytes = dataEl ? ebmlPayload(b, dataEl) : new Uint8Array();
        const objectMetadata = decodeEmbeddedObjectMetadata(bytes, mime);
        const row = {
            filename,
            ...decodedTextField(filename, "filename_decoded"),
            mime_type: mime,
            description,
            ...decodedTextField(description, "description_decoded"),
            uid: readEbmlUInt(b, firstEbmlChild(file, 0x46ae)),
            byte_length: bytes.length,
            ...objectMetadata,
        };
        if (dataEl) {
            const embedded = addEmbedded(report, "matroska:Attachment", mime, bytes.length, description, filename);
            if (objectMetadata.object_image) embedded.metadata = objectMetadata.object_image;
        }
        if (objectMetadata.object_jumbf || /c2pa|jumbf/i.test(mime || "")) {
            recordC2paCarrier(report, {
                source: "matroska:Attachment",
                content_type: mime,
                filename,
                description,
                byte_length: bytes.length,
            }, objectMetadata.object_jumbf);
        }
        recordElevenLabsMetadata(report, `matroska:Attachment:${filename || rows.length}`, row);
        rows.push(row);
    }
    return rows;
}

/** Returns an EBML payload slice. */
function ebmlPayload(b, element) {
    return b.slice(element.data_offset, Math.min(b.length, element.data_offset + (element.size || 0)));
}

/** Reads an unsigned integer EBML payload. */
function readEbmlUInt(b, element) {
    if (!element || element.size === null || element.size > 8) return null;
    let value = 0n;
    for (const byte of ebmlPayload(b, element)) value = (value << 8n) | BigInt(byte);
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

/** Reads a float EBML payload. */
function readEbmlFloat(b, element) {
    if (!element || element.size === null) return null;
    const bytes = ebmlPayload(b, element);
    try {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes.length === 4) return view.getFloat32(0, false);
        if (bytes.length === 8) return view.getFloat64(0, false);
    } catch {
        return null;
    }
    return readEbmlUInt(b, element);
}

/** Reads a UTF-8 EBML string payload. */
function readEbmlText(b, element, maxBytes = 1024 * 512) {
    if (!element || element.size === null) return null;
    const bytes = ebmlPayload(b, element).slice(0, maxBytes);
    return safeUtf8(bytes).replace(/\u0000/g, "").trim() || null;
}

/** Reads an EBML binary value as hex. */
function readEbmlHex(b, element) {
    if (!element || element.size === null) return null;
    const bytes = ebmlPayload(b, element);
    return bytes.length ? bytesToHex(bytes) : null;
}

/** Reads a Matroska DateUTC payload. */
function readEbmlDate(b, element) {
    if (!element || element.size !== 8) return null;
    const bytes = ebmlPayload(b, element);
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
    if (bytes[0] & 0x80) value -= 1n << 64n;
    const date = new Date(Date.UTC(2001, 0, 1) + Number(value / 1000000n));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
