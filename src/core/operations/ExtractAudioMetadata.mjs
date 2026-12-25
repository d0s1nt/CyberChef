/**
 * @author d0s1nt [d0s1nt@cyberchefaudio]
 * @copyright Crown Copyright 2025
 * @license Apache-2.0
 */

/* eslint-disable camelcase */

import Operation from "../Operation.mjs";
import OperationError from "../errors/OperationError.mjs";
import Utils from "../Utils.mjs";
import { runHash } from "../lib/Hash.mjs";
import { makeEmptyReport, sniffContainer } from "../lib/AudioMetaSchema.mjs";
import {
    parseMp3, parseRiffWave, parseFlac, parseOgg,
    parseMp4BestEffort, parseAiffBestEffort,
    parseAacAdts, parseAc3, parseWmaAsf, parseMatroskaWebm,
} from "../lib/AudioParsers.mjs";

/**
 * Extract Audio Metadata operation.
 */
class ExtractAudioMetadata extends Operation {
    /** Creates the Extract Audio Metadata operation. */
    constructor() {
        super();

        this.name = "Extract Audio Metadata";
        this.module = "Default";
        this.description =
            "Extract common audio/video metadata across MP3 (ID3v2/ID3v1/GEOB), WAV/BWF/BW64/AVI (RIFF), FLAC (Vorbis Comment/Picture), OGG/Opus, AAC, AC3, WMA/ASF, MP4/M4A/MOV, WebM/Matroska, and AIFF. Outputs normalized JSON.";
        this.infoURL = "https://wikipedia.org/wiki/Audio_file_format";
        this.inputType = "ArrayBuffer";
        this.outputType = "JSON";
        this.presentType = "html";

        this.args = [
            { name: "Filename (optional)", type: "string", value: "" },
            { name: "Max embedded text bytes (iXML/axml/etc)", type: "number", value: 1024 * 512 },
            { name: "Host provenance sidecar (optional xattr/mdls/Gmail text)", type: "text", value: "" },
        ];
    }

    /**
     * @param {ArrayBuffer} input
     * @param {Object[]} args
     * @returns {Object}
     */
    run(input, args) {
        const filename = (args?.[0] || "").trim() || null;
        const maxTextBytes = Number.isFinite(args?.[1]) ? Math.max(1024, args[1]) : 1024 * 512;
        const hostSidecar = typeof args?.[2] === "string" ? args[2] : "";

        if (!(input instanceof ArrayBuffer) || input.byteLength === 0)
            throw new OperationError("No input data. Load an audio file (drag/drop or use the open file button).");

        const bytes = new Uint8Array(input);
        const container = sniffContainer(bytes);
        const report = makeEmptyReport(filename, bytes.length, container);
        report.artifact.hashes = calculateArtifactHashes(input);

        try {
            const parsers = {
                mp3: () => parseMp3(bytes, report, maxTextBytes),
                wav: () => parseRiffWave(bytes, report, maxTextBytes),
                bw64: () => parseRiffWave(bytes, report, maxTextBytes),
                rf64: () => parseRiffWave(bytes, report, maxTextBytes),
                avi: () => parseRiffWave(bytes, report, maxTextBytes),
                flac: () => parseFlac(bytes, report, maxTextBytes),
                ogg: () => parseOgg(bytes, report),
                opus: () => parseOgg(bytes, report),
                mp4: () => parseMp4BestEffort(bytes, report),
                m4a: () => parseMp4BestEffort(bytes, report),
                mov: () => parseMp4BestEffort(bytes, report),
                aiff: () => parseAiffBestEffort(bytes, report, maxTextBytes),
                aac: () => parseAacAdts(bytes, report, maxTextBytes),
                ac3: () => parseAc3(bytes, report),
                wma: () => parseWmaAsf(bytes, report),
                webm: () => parseMatroskaWebm(bytes, report, maxTextBytes),
                matroska: () => parseMatroskaWebm(bytes, report, maxTextBytes),
            };
            if (parsers[container.type]) {
                parsers[container.type]();
            } else {
                report.errors.push({ stage: "sniff", message: "Unknown/unsupported container (best-effort scan not implemented)." });
            }
        } catch (e) {
            report.errors.push({ stage: "parse", message: String(e?.message || e) });
        }
        applyHostProvenanceSidecar(report, hostSidecar);
        addAttributionNextSteps(report);

        return compactReport(report);
    }

    /** Renders the extracted metadata as an HTML table. */
    present(data) {
        if (!data || typeof data !== "object") return JSON.stringify(data, null, 4);

        const esc = Utils.escapeHtml;
        const formatValue = (v) => {
            if (v === null) return "null";
            if (v === undefined) return "";
            if (typeof v === "object") return JSON.stringify(v);
            return String(v);
        };
        const renderValue = (v) => {
            const formatted = formatValue(v);
            const escaped = esc(formatted);
            if (formatted.includes("\n")) {
                return `<pre style="white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;margin:0">${escaped}</pre>`;
            }
            return formatted.length > 120 ?
                `<span style="overflow-wrap:anywhere;word-break:break-word">${escaped}</span>` :
                escaped;
        };
        const row = (k, v) => `<tr><td>${esc(String(k))}</td><td>${renderValue(v)}</td></tr>`;
        const section = (title) => `<tr><th colspan="2" style="background:#e9ecef;text-align:center">${esc(title)}</th></tr>`;
        const objRows = (obj, filter = (v) => v !== null) => {
            for (const [k, v] of Object.entries(obj)) {
                if (filter(v)) html += row(k, v);
            }
        };
        const objSection = (obj, title, filter) => {
            if (!obj) return;
            html += section(title);
            objRows(obj, filter);
        };
        const listSection = (arr, title, fmt) => {
            if (!arr?.length) return;
            html += section(title);
            for (const [idx, item] of arr.entries()) html += fmt(item, idx);
        };
        const hasDecodedSidecar = (obj) => !!obj && typeof obj === "object" &&
            (Object.keys(obj).some((key) => key.endsWith("_decoded") || key.endsWith("_json") || key.endsWith("_unwrapped") || key.endsWith("_cbor")) ||
                ["picture", "image_metadata", "embedded_metadata", "metadata", "object_image", "object_jumbf"].some((key) => obj[key]));
        const decodedOrValue = (obj, valueKey = "value") => hasDecodedSidecar(obj) ? obj : obj?.[valueKey];
        const stripRoot = (path) => path.replace(/^\$\.?/, "");
        const fieldKey = (prefix, path) => {
            const fieldPath = stripRoot(path);
            return fieldPath ? `${prefix}.${fieldPath}` : prefix;
        };
        const summarizeGeob = (geob) => {
            const summary = {
                mimeType: geob.mimeType || null,
                filename: geob.filename || null,
                description: geob.description || null,
                object_bytes: geob.object_bytes ?? 0,
            };

            if (geob.object_json !== undefined) {
                summary.object_json = geob.object_json;
            } else if (geob.object_jumbf) {
                summary.object_jumbf = geob.object_jumbf;
            } else if (geob.object_cbor !== undefined) {
                summary.object_cbor = geob.object_cbor;
            } else if (geob.object_unwrapped) {
                summary.object_unwrapped = geob.object_unwrapped;
            } else if (geob.object_text) {
                summary.object_text = geob.object_text;
                if (geob.object_text_truncated) summary.object_text_truncated = true;
            } else if (geob.object_hex_preview) {
                summary.object_hex_preview = geob.object_hex_preview;
            }
            if (geob.object_image) summary.object_image = geob.object_image;

            if (geob.object_truncated) summary.object_truncated = true;
            return summary;
        };
        const summarizeJumbfBox = (box) => {
            const desc = box.description || {};
            const payload = box.payload_type ?
                `${String(box.payload_type).toUpperCase()} ${box.decoded ? "decoded" : "not decoded"}` :
                box.data_hex_preview ? "binary preview" : null;
            return [
                box.type_name || box.type,
                desc.content_type ? `content: ${desc.content_type}` : null,
                desc.content_type_code ? `code: ${desc.content_type_code}` : null,
                `${(box.size || 0).toLocaleString()} bytes`,
                `offset: ${box.offset ?? "unknown"}`,
                box.payload_bytes !== undefined ? `payload: ${(box.payload_bytes || 0).toLocaleString()} bytes` : null,
                box.bytes_read !== undefined ? `read: ${(box.bytes_read || 0).toLocaleString()} bytes` : null,
                box.trailing_bytes ? `trailing: ${(box.trailing_bytes || 0).toLocaleString()} bytes` : null,
                box.warning ? `warning: ${box.warning}` : null,
                payload,
                `path: ${box.path}`,
            ].filter(Boolean).join(" | ");
        };
        const formatSeconds = (seconds) => Number.isFinite(seconds) ? `${seconds.toFixed(3)} s` : null;
        const formatBitRate = (bitsPerSecond) => Number.isFinite(bitsPerSecond) ?
            `${(bitsPerSecond / 1000).toFixed(1)} kb/s` :
            null;
        const summarizeMp4Technical = (mp4) => {
            const tech = mp4?.technical || {};
            const summary = [];
            const fileType = tech.file_type;
            if (fileType?.major_brand) {
                summary.push({
                    key: "File type",
                    value: [
                        `major brand: ${fileType.major_brand}`,
                        fileType.compatible_brands?.length ? `compatible: ${fileType.compatible_brands.join(", ")}` : null,
                    ].filter(Boolean).join(" | "),
                });
            }
            if (tech.movie) {
                summary.push({
                    key: "Movie",
                    value: [
                        formatSeconds(tech.movie.duration_seconds),
                        tech.movie.time_scale ? `timescale: ${tech.movie.time_scale}` : null,
                        tech.movie.creation_time_iso ? `created: ${tech.movie.creation_time_iso}` : null,
                        tech.movie.modification_time_iso ? `modified: ${tech.movie.modification_time_iso}` : null,
                    ].filter(Boolean).join(" | "),
                });
            }
            const mediaData = tech.media_data?.[0];
            if (mediaData) {
                summary.push({
                    key: "Media data",
                    value: [
                        `${(mediaData.data_size ?? 0).toLocaleString()} bytes`,
                        `offset: ${mediaData.data_offset}`,
                    ].join(" | "),
                });
            }
            if (tech.estimated_bit_rate || tech.estimated_media_bit_rate) {
                summary.push({
                    key: "Estimated bitrate",
                    value: [
                        tech.estimated_bit_rate ? `container: ${formatBitRate(tech.estimated_bit_rate)}` : null,
                        tech.estimated_media_bit_rate ? `media: ${formatBitRate(tech.estimated_media_bit_rate)}` : null,
                    ].filter(Boolean).join(" | "),
                });
            }
            for (const [idx, track] of (tech.tracks || []).entries()) {
                const sampleEntry = track.sample_description?.entries?.[0] || {};
                const asc = sampleEntry.esds?.audio_specific_config || {};
                summary.push({
                    key: `Track ${track.track_header?.track_id ?? idx + 1}`,
                    value: [
                        track.handler_name || track.handler_type || null,
                        asc.audio_object_type_name ? `codec: ${asc.audio_object_type_name}` : null,
                        sampleEntry.audio_format ? `format: ${sampleEntry.audio_format}` : sampleEntry.video_format ? `format: ${sampleEntry.video_format}` : null,
                        asc.sample_rate ? `sample rate: ${asc.sample_rate} Hz` : sampleEntry.sample_rate ? `sample rate: ${sampleEntry.sample_rate} Hz` : null,
                        asc.channel_layout ? `channels: ${asc.channel_layout}` : sampleEntry.channel_count ? `channels: ${sampleEntry.channel_count}` : null,
                        sampleEntry.width && sampleEntry.height ? `dimensions: ${sampleEntry.width}x${sampleEntry.height}` : null,
                        sampleEntry.compressor_name ? `compressor: ${sampleEntry.compressor_name}` : null,
                        sampleEntry.channel_count && asc.channel_configuration ? `sample-entry channels: ${sampleEntry.channel_count}` : null,
                        sampleEntry.sample_size_bits ? `sample size: ${sampleEntry.sample_size_bits} bit` : null,
                        sampleEntry.depth ? `depth: ${sampleEntry.depth}` : null,
                        track.sample_table?.sample_sizes?.sample_count ? `samples: ${track.sample_table.sample_sizes.sample_count}` :
                            track.sample_table?.time_to_sample?.total_sample_count ? `samples: ${track.sample_table.time_to_sample.total_sample_count}` : null,
                        track.sample_table?.chunk_offsets?.entry_count ? `chunks: ${track.sample_table.chunk_offsets.entry_count}` : null,
                        track.sound_media_header?.balance !== undefined ? `balance: ${track.sound_media_header.balance}` : null,
                        track.media?.language ? `language: ${track.media.language}` : null,
                        formatSeconds(track.media?.duration_seconds || track.track_header?.duration_seconds),
                    ].filter(Boolean).join(" | "),
                });
            }
            return summary;
        };
        const summarizeAviMainHeader = (hdr) => hdr ? [
            hdr.width && hdr.height ? `${hdr.width}x${hdr.height}` : null,
            hdr.total_frames ? `${hdr.total_frames.toLocaleString()} frames` : null,
            formatSeconds(hdr.duration_seconds),
            hdr.streams ? `${hdr.streams} stream(s)` : null,
            hdr.microseconds_per_frame ? `${hdr.microseconds_per_frame} us/frame` : null,
        ].filter(Boolean).join(" | ") : "";
        const summarizeAviStreamHeader = (stream) => [
            stream.type_name || stream.type,
            stream.handler ? `handler: ${stream.handler}` : null,
            stream.rate && stream.scale ? `rate: ${stream.rate}/${stream.scale}` : null,
            stream.length ? `length: ${stream.length}` : null,
            formatSeconds(stream.duration_seconds),
        ].filter(Boolean).join(" | ");
        const summarizeMp4IlstItem = (item) => {
            const parts = [];
            if (item.source_type === "udta") parts.push("source: udta");
            if (item.key_index) parts.push(`key: ${item.key_index}${item.key_namespace ? `/${item.key_namespace}` : ""}`);
            if (item.mean) parts.push(`mean: ${item.mean}`);
            if (item.name && item.name !== item.key) parts.push(`name: ${item.name}`);
            const valueSummaries = (item.values || []).map((value) => {
                const type = value.data_type_name || (value.data_type !== null ? `type ${value.data_type}` : null);
                const rendered = value.value !== null && value.value !== undefined ? formatValue(value.value) : null;
                const decoded = value.value_decoded ? `decoded: ${formatValue(value.value_decoded)}` : null;
                const json = value.value_json ? `json: ${formatValue(value.value_json)}` : null;
                const embedded = value.embedded_metadata ? `embedded: ${formatValue(value.embedded_metadata)}` : null;
                return [type, rendered, decoded, json, embedded].filter(Boolean).join(": ");
            }).filter(Boolean);
            if (valueSummaries.length) parts.push(valueSummaries.join("; "));
            if (item.source_type === "udta" && item.value) parts.push(`value: ${formatValue(item.value)}`);
            if (item.itunes_gapless) parts.push(`gapless: ${formatValue(item.itunes_gapless)}`);
            if (item.location) parts.push(`location: ${formatValue(item.location)}`);
            if (!parts.length && item.value !== null && item.value !== undefined) parts.push(formatValue(item.value));
            parts.push(`${(item.size || 0).toLocaleString()} bytes @ offset ${item.offset}`);
            return parts.filter(Boolean).join(" | ");
        };
        const summarizeMp4Payload = (payload) => ({
            type: payload.type,
            content_type: payload.content_type || null,
            byte_length: payload.byte_length,
            uuid: payload.uuid || null,
            text: payload.text || null,
            text_json: payload.text_json,
            text_decoded: payload.text_decoded,
            object_image: payload.object_image,
            object_jumbf: payload.object_jumbf,
            payload_unwrapped: payload.payload_unwrapped,
        });
        const summarizeMatroskaInfo = (info) => info ? [
            info.title ? `title: ${info.title}` : null,
            formatSeconds(info.duration_seconds),
            info.muxing_app ? `muxing: ${info.muxing_app}` : null,
            info.writing_app ? `writing: ${info.writing_app}` : null,
            info.date_utc ? `date: ${info.date_utc}` : null,
        ].filter(Boolean).join(" | ") : "";
        const summarizeMatroskaTrack = (track) => [
            track.type_name || track.type,
            track.codec_id ? `codec: ${track.codec_id}` : null,
            track.codec_name ? `name: ${track.codec_name}` : null,
            track.language_ietf || track.language ? `language: ${track.language_ietf || track.language}` : null,
            track.video?.pixel_width && track.video?.pixel_height ? `${track.video.pixel_width}x${track.video.pixel_height}` : null,
            track.audio?.sampling_frequency ? `${track.audio.sampling_frequency} Hz` : null,
            track.audio?.channels ? `${track.audio.channels} channel(s)` : null,
        ].filter(Boolean).join(" | ");
        const flattenMatroskaTags = (tags, depth = 0, rows = []) => {
            for (const tag of tags || []) {
                rows.push({ depth, tag });
                flattenMatroskaTags(tag.children, depth + 1, rows);
            }
            return rows;
        };
        const summarizeMatroskaAttachment = (item) => ({
            filename: item.filename || null,
            mime_type: item.mime_type || null,
            description: item.description || null,
            uid: item.uid || null,
            byte_length: item.byte_length,
            object_image: item.object_image,
            object_jumbf: item.object_jumbf,
            object_json: item.object_json,
            object_unwrapped: item.object_unwrapped,
        });
        const summarizeEmbedded = (item) => {
            const summary = `${item.source || "unknown"} | ${item.content_type || "unknown"} | ${(item.byte_length ?? 0).toLocaleString()} bytes${item.description ? ` | ${item.description}` : ""}`;
            return item.metadata ? { summary, metadata: item.metadata } : summary;
        };
        const summarizeAttributionSignal = (signal) => [
            signal.evidence ? `evidence: ${formatValue(signal.evidence)}` : null,
            signal.confidence ? `confidence: ${signal.confidence}` : null,
            signal.interpretation || null,
        ].filter(Boolean).join(" | ");
        const summarizeForensicCheck = (check) => [
            check.status ? `status: ${check.status}` : null,
            check.detail || null,
        ].filter(Boolean).join(" | ");
        const summarizeMp4SlackAtom = (atom) => [
            `${atom.payload_bytes ?? 0} payload bytes`,
            atom.zero_filled ? "zero-filled" : `${atom.nonzero_bytes ?? 0} non-zero bytes`,
            `entropy: ${atom.entropy}`,
            atom.printable_strings?.length ? `strings: ${formatValue(atom.printable_strings)}` : null,
            `offset: ${atom.offset}`,
        ].filter(Boolean).join(" | ");
        const summarizeHostArtifact = (artifact) => ({
            downloaded_dates: artifact.downloaded_dates,
            last_used_date: artifact.last_used_date,
            source_urls: artifact.source_urls,
            quarantine: artifact.quarantine,
            gmail: artifact.gmail,
            filesystem: artifact.filesystem,
            spotlight: artifact.spotlight,
            limitations: artifact.limitations,
        });
        const collectJumbfBoxes = (boxes, depth = 0, rows = []) => {
            for (const box of boxes || []) {
                rows.push({ depth, box });
                if (box.children?.length) collectJumbfBoxes(box.children, depth + 1, rows);
            }
            return rows;
        };
        const flattenFields = (value, path = "", rows = []) => {
            if (value === null || value === undefined || typeof value !== "object") {
                rows.push({ path: path || "value", value });
                return rows;
            }

            if (Array.isArray(value)) {
                if (!value.length) rows.push({ path: path || "value", value: [] });
                value.forEach((item, i) => flattenFields(item, `${path || "value"}[${i}]`, rows));
                return rows;
            }

            const entries = Object.entries(value);
            if (!entries.length) rows.push({ path: path || "value", value: {} });
            for (const [key, child] of entries) flattenFields(child, path ? `${path}.${key}` : key, rows);
            return rows;
        };

        let html = `<table class="table table-hover table-sm table-bordered" style="table-layout:fixed;width:100%;border-collapse:collapse;margin:0">`;
        html += `<colgroup><col style="width:28%"><col style="width:72%"></colgroup>`;

        html += section("Artifact");
        html += row("Filename", data.artifact?.filename || "(none)");
        html += row("Size", `${(data.artifact?.byte_length ?? 0).toLocaleString()} bytes`);
        if (data.artifact?.hashes?.sha256) html += row("SHA-256", data.artifact.hashes.sha256);
        if (data.artifact?.hashes?.sha1) html += row("SHA-1", data.artifact.hashes.sha1);
        if (data.artifact?.hashes?.md5) html += row("MD5", data.artifact.hashes.md5);
        html += row("Container", data.artifact?.container?.type);
        html += row("MIME", data.artifact?.container?.mime);
        if (data.artifact?.container?.brand) html += row("Brand", data.artifact.container.brand);

        html += section("Detections");
        html += row("Metadata systems", (data.detections?.metadata_systems || []).join(", ") || "None");
        html += row("Provenance systems", (data.detections?.provenance_systems || []).join(", ") || "None");
        html += row("Forensic systems", (data.detections?.forensic_systems || []).join(", ") || "None");
        html += row("Metadata sources", (data.detections?.metadata_sources || []).join(", ") || "None");

        const common = data.tags?.common || {};
        html += section("Common Tags");
        if (Object.values(common).some((v) => v !== null)) {
            for (const [key, val] of Object.entries(common)) {
                if (val !== null) html += row(key.charAt(0).toUpperCase() + key.slice(1), val);
            }
        } else {
            html += row("(none)", "No common tags found");
        }

        const forensic = data.forensic || {};
        listSection(forensic.attribution_summary?.signals, "Forensic Attribution Signals", (signal) =>
            row(signal.source || "(signal)", summarizeAttributionSignal(signal)));
        listSection(forensic.attribution_summary?.limitations, "Forensic Attribution Limitations", (limitation, idx) =>
            row(`Limitation ${(idx ?? 0) + 1}`, limitation));
        if (forensic.media?.mp4) {
            const mp4Forensic = forensic.media.mp4;
            html += section("MP4 Forensic Analysis");
            if (mp4Forensic.timeline) html += row("Timeline", mp4Forensic.timeline);
            if (mp4Forensic.media_accounting) html += row("Media accounting", mp4Forensic.media_accounting);
            if (mp4Forensic.absent_indicators?.length) html += row("Absent markers", mp4Forensic.absent_indicators.join(", "));
            for (const atom of mp4Forensic.slack?.free_atoms || [])
                html += row(`${atom.type} atom`, summarizeMp4SlackAtom(atom));
            for (const handler of mp4Forensic.handler_vendors || [])
                html += row(`Handler ${handler.path}`, handler);
            for (const indicator of mp4Forensic.software_indicators || [])
                html += row(indicator.source, indicator);
            for (const check of mp4Forensic.consistency_checks || [])
                html += row(check.check, summarizeForensicCheck(check));
        }
        if (forensic.host_artifacts) {
            html += section("Host Provenance Sidecar");
            html += row("Summary", summarizeHostArtifact(forensic.host_artifacts));
        }
        listSection(forensic.osint_next_steps, "Attribution Next Steps", (step) =>
            row(step.method || "(step)", step));

        objSection(data.tags?.raw?.mpeg, "MPEG Audio Stream");

        const id3v2Frames = data.tags?.raw?.id3v2?.frames || [];
        const geobFrames = id3v2Frames.filter((f) => f.geob);
        const displayId3v2Frames = id3v2Frames.filter((f) => !isC2paCarrierFrame(f));
        const displayGeobFrames = geobFrames.filter((f) => !isC2paCarrierFrame(f));

        objSection(data.tags?.raw?.id3v2?.header, "ID3v2 Header");
        listSection(displayId3v2Frames, "ID3v2 Frames", (f) => {
            const val = f.geob ? summarizeGeob(f.geob) : f.decoded ?? `(${f.size} bytes)`;
            return row(f.id + (f.description ? ` \u2014 ${f.description}` : ""), val);
        });
        listSection(displayGeobFrames, "ID3v2 GEOB Objects", (f) =>
            row(f.geob.filename || f.geob.description || f.geob.mimeType || f.id, summarizeGeob(f.geob)));
        for (const f of displayGeobFrames.filter((frame) => frame.geob?.object_json !== undefined)) {
            html += section("ID3v2 GEOB Decoded Fields");
            const prefix = f.geob.filename || f.geob.description || f.id;
            for (const field of flattenFields(f.geob.object_json))
                html += row(fieldKey(prefix, field.path), field.value);
        }
        listSection(data.tags?.raw?.id3v2?.apic, "ID3v2 Attached Pictures", (f) =>
            row(f.description || f.picture_type_name || f.mime_type || "(picture)", f));
        listSection(data.tags?.raw?.id3v2?.priv, "ID3v2 Private Frames", (f) => row(f.owner_identifier || "(no owner)", f));
        listSection(data.tags?.raw?.id3v2?.ufid, "ID3v2 Unique File IDs", (f) => row(f.owner_identifier || "(no owner)", f));
        listSection(data.tags?.raw?.id3v2?.wxxx, "ID3v2 User URLs", (f) => row(f.description || "(no description)", decodedOrValue(f, "url")));
        listSection(data.tags?.raw?.id3v2?.urls, "ID3v2 URL Frames", (f) =>
            row(f.frame_id + (f.description ? ` \u2014 ${f.description}` : ""), decodedOrValue(f, "url")));
        listSection(data.tags?.raw?.id3v2?.uslt, "ID3v2 Lyrics/Text", (f) => row(f.description || f.language || "(lyrics)", f));
        listSection(data.tags?.raw?.id3v2?.popm, "ID3v2 Popularimeters", (f) => row(f.email || "(no email)", f));
        objSection(data.tags?.raw?.id3v1, "ID3v1", (v) => !!v);
        listSection(data.tags?.raw?.apev2?.items, "APEv2 Tags", (i) => row(i.key, decodedOrValue(i)));

        objSection(data.tags?.raw?.ogg?.stream, "Ogg Stream");
        if (data.tags?.raw?.vorbis_comments?.comments?.length) {
            html += section("Vorbis Comments");
            html += row("Vendor", data.tags.raw.vorbis_comments.vendor);
            for (const c of data.tags.raw.vorbis_comments.comments) html += row(c.key, decodedOrValue(c));
        }

        objSection(data.tags?.raw?.riff?.format, "WAV Format");
        objSection(data.tags?.raw?.riff?.info, "RIFF INFO", () => true);
        objSection(data.tags?.raw?.riff?.info_decoded, "RIFF INFO Decoded", () => true);
        objSection(data.tags?.raw?.riff?.bext, "BWF bext");
        if (data.tags?.raw?.riff?.avi_main_header)
            html += section("AVI Main Header") + row("Summary", summarizeAviMainHeader(data.tags.raw.riff.avi_main_header));
        listSection(data.tags?.raw?.riff?.avi_stream_headers, "AVI Stream Headers", (s, i) => row(`Stream ${(i ?? 0) + 1}`, summarizeAviStreamHeader(s)));
        listSection(data.tags?.raw?.riff?.chunks, "RIFF Chunks", (c) => row(c.id, `${c.size} bytes @ offset ${c.offset}${c.truncated ? ` (truncated; ${c.available_size ?? 0} bytes available)` : ""}`));
        listSection(data.tags?.raw?.flac?.blocks, "FLAC Metadata Blocks", (b) => row(b.type, `${b.length} bytes`));

        const mp4Technical = summarizeMp4Technical(data.tags?.raw?.mp4);
        listSection(mp4Technical, "MP4 Technical Summary", (item) => row(item.key, item.value));

        if (data.tags?.raw?.mp4?.top_level_atoms?.length) {
            html += section("MP4 Top-Level Atoms");
            const atoms = data.tags.raw.mp4.top_level_atoms;
            for (const a of atoms.slice(0, 50)) {
                const truncation = a.truncated ? ` (truncated; ${a.available_size} bytes available)` : "";
                html += row(a.type, `${a.size} bytes @ offset ${a.offset}${truncation}`);
            }
            if (atoms.length > 50) html += row("...", `${atoms.length - 50} more atoms`);
        }
        listSection(data.tags?.raw?.mp4?.ilst_items, "MP4 Metadata Items", (i) => row(i.key, summarizeMp4IlstItem(i)));
        listSection(data.tags?.raw?.mp4?.udta_items, "QuickTime User Data Items", (i) => row(i.key, summarizeMp4IlstItem(i)));
        listSection(data.tags?.raw?.mp4?.keys, "MP4 Metadata Keys", (k) => row(k.index, `${k.namespace}:${k.key}`));
        listSection(data.tags?.raw?.mp4?.metadata_payloads, "MP4 Metadata Payloads", (p) => row(p.path, summarizeMp4Payload(p)));

        objSection(data.tags?.raw?.aiff?.format, "AIFF Format");
        listSection(data.tags?.raw?.aiff?.chunks, "AIFF Chunks", (c) => row(c.id, decodedOrValue(c)));
        objSection(data.tags?.raw?.aac, "AAC ADTS");
        objSection(data.tags?.raw?.ac3, "AC3 (Dolby Digital)");
        objSection(data.tags?.raw?.asf?.content_description, "ASF Content Description", (v) => !!v);
        listSection(data.tags?.raw?.asf?.extended_content, "ASF Extended Content", (d) => row(d.name, decodedOrValue(d)));
        objSection(data.tags?.raw?.asf?.file_properties, "ASF File Properties");
        listSection(data.tags?.raw?.asf?.stream_properties, "ASF Stream Properties", (s) => row(s.stream_number || "(stream)", s));
        objSection(data.tags?.raw?.matroska?.ebml, "EBML Header");
        if (data.tags?.raw?.matroska?.info)
            html += section("Matroska/WebM Info") + row("Summary", summarizeMatroskaInfo(data.tags.raw.matroska.info));
        listSection(data.tags?.raw?.matroska?.tracks, "Matroska/WebM Tracks", (t) => row(t.number || "(track)", summarizeMatroskaTrack(t)));
        listSection(flattenMatroskaTags(data.tags?.raw?.matroska?.tags), "Matroska/WebM Tags", (t) =>
            row(`${"> ".repeat(t.depth)}${t.tag.name || "(tag)"}`, decodedOrValue(t.tag)));
        listSection(data.tags?.raw?.matroska?.attachments, "Matroska/WebM Attachments", (a) =>
            row(a.filename || a.mime_type || "(attachment)", summarizeMatroskaAttachment(a)));
        listSection(data.embedded, "Embedded Objects", (e) => row(e.id, summarizeEmbedded(e)));

        if (data.metadata_sources?.elevenlabs?.present) {
            html += section("ElevenLabs Metadata Source");
            for (const entry of (data.metadata_sources.elevenlabs.entries || []))
                html += row(entry.source, entry.metadata);
        }

        if (data.provenance?.c2pa) {
            html += section("C2PA Provenance");
            if (data.provenance.c2pa.carrier) {
                for (const [key, value] of Object.entries(data.provenance.c2pa.carrier))
                    html += row(`Carrier ${key}`, value);
            }
            if (data.provenance.c2pa.manifest_store?.active_manifest_urn)
                html += row("Active manifest", data.provenance.c2pa.manifest_store.active_manifest_urn);
            if (data.provenance.c2pa.manifest_store?.claim_generator)
                html += row("Claim generator", data.provenance.c2pa.manifest_store.claim_generator);
            if (data.provenance.c2pa.signature?.algorithm)
                html += row("Signature algorithm", data.provenance.c2pa.signature.algorithm);
            html += row("Signature validation", "Not performed (manifest structure is decoded, not verified)");
            if (data.provenance.c2pa.jumbf) {
                const jumbf = data.provenance.c2pa.jumbf;
                html += section("C2PA/JUMBF Structure");
                html += row("Summary", [
                    `format: ${jumbf.format}`,
                    `${(jumbf.box_count || 0).toLocaleString()} boxes`,
                    `labels: ${(jumbf.labels || []).join(" > ") || "none"}`,
                    jumbf.truncated ? "truncated" : "complete",
                ].join(" | "));
                for (const item of collectJumbfBoxes(jumbf.boxes)) {
                    const label = item.box.description?.label || item.box.type || "box";
                    html += row(`${"> ".repeat(item.depth)}${label}`, summarizeJumbfBox(item.box));
                }
            }
            if (data.provenance.c2pa.assertions?.length) {
                html += row("Assertions", data.provenance.c2pa.assertions.length);
                for (const assertion of data.provenance.c2pa.assertions) {
                    html += section(`C2PA Assertion: ${assertion.label || assertion.type || "unknown"}`);
                    html += row("Type", assertion.type);
                    html += row("Source", assertion.source);
                    for (const field of flattenFields(assertion.value))
                        html += row(field.path, field.value);
                }
            }
        }

        listSection(data.errors, "Errors", (e) => row(e.stage, e.message));

        html += "</table>";
        return html;
    }
}

/** Calculates common forensic digests for chain-of-custody and correlation. */
function calculateArtifactHashes(input) {
    return {
        sha256: runHash("sha256", input, { rounds: 64 }),
        sha1: runHash("sha1", input, { rounds: 80 }),
        md5: runHash("md5", input),
    };
}

/** Parses optional host-side provenance pasted by the user, such as xattr or Gmail URL text. */
function applyHostProvenanceSidecar(report, text) {
    if (!text?.trim()) return;
    const artifact = parseHostProvenanceSidecar(text);
    if (!artifact) return;

    const forensic = ensureForensic(report);
    forensic.host_artifacts = artifact;
    pushUniqueLocal(report.detections.forensic_systems, "host_provenance_sidecar");

    if (artifact.quarantine) {
        forensic.attribution_summary.signals.push({
            source: "macos:quarantine",
            evidence: `${artifact.quarantine.agent || "unknown agent"}${artifact.quarantine.timestamp_iso ? ` @ ${artifact.quarantine.timestamp_iso}` : ""}`,
            interpretation: "macOS quarantine records the local download/opening agent and timestamp, not the media creator.",
            confidence: "host-context",
        });
    }
    if (artifact.gmail) {
        forensic.attribution_summary.signals.push({
            source: "host:wherefroms:gmail",
            evidence: artifact.gmail,
            interpretation: "Gmail attachment identifiers can correlate the file to a mailbox message/thread in the authenticated account.",
            confidence: "delivery-path",
        });
    }
    for (const limitation of artifact.limitations || [])
        pushUniqueLocal(forensic.attribution_summary.limitations, limitation);
}

/** Adds safe, local-first attribution next steps based on discovered evidence. */
function addAttributionNextSteps(report) {
    const forensic = report.forensic;
    if (!forensic) return;
    const hasEvidence = forensic.host_artifacts || forensic.media || forensic.attribution_summary?.signals?.length;
    if (!hasEvidence) return;
    if (!forensic.host_artifacts)
        pushUniqueLocal(forensic.attribution_summary.limitations, "No host provenance sidecar was supplied; download source, browser history and filesystem attribution cannot be assessed from media bytes alone.");

    const add = (step) => {
        if (!forensic.osint_next_steps) forensic.osint_next_steps = [];
        if (!forensic.osint_next_steps.some((item) => item.method === step.method))
            forensic.osint_next_steps.push(step);
    };

    if (forensic.host_artifacts?.gmail) {
        add({
            method: "Gmail UI correlation",
            action: "Search the authenticated mailbox for filename:m4a, the attachment filename, date range, and has:attachment.",
            proves: "Links this downloaded file to a visible mailbox message/thread.",
            cannot_prove: "That the sender authored the audio.",
        });
        add({
            method: "Gmail Takeout/MBOX headers",
            action: "Export or inspect the message locally and preserve From, Return-Path, Message-ID, Received, DKIM, SPF, DMARC and MIME attachment headers.",
            proves: "Stronger email transport and sender-account context.",
            cannot_prove: "Human authorship if an account was delegated, automated or compromised.",
        });
    }
    add({
        method: "Browser/download history",
        action: "Correlate local browser download records with the filename, timestamp, source URL/referrer and target path.",
        proves: "Local acquisition path and timing.",
        cannot_prove: "Original media creator.",
    });
    add({
        method: "Chain of custody",
        action: "Record original path, size, hash, filesystem timestamps, xattrs and tool versions before modifying or uploading the file.",
        proves: "Repeatability and local evidence handling.",
        cannot_prove: "Pre-acquisition integrity without earlier trusted hashes or backups.",
    });
}

/** Converts pasted host text into bounded structured evidence. */
function parseHostProvenanceSidecar(text) {
    const urls = [...new Map(extractUrls(text).map(parseAttributionUrl).map((url) => [JSON.stringify(url), url])).values()];
    const quarantine = parseMacQuarantine(text);
    const downloadedDates = extractOffsetDates(text);
    const lastUsedDate = parseMacLastUsedDate(text);
    const filesystem = parseFilesystemContext(text);
    const spotlight = parseSpotlightStatus(text);
    const gmail = parseGmailClues(urls);
    const limitations = [];

    if (quarantine || urls.length || downloadedDates.length || lastUsedDate || filesystem || spotlight)
        limitations.push("Host provenance sidecars can be copied or edited; treat them as local acquisition evidence unless corroborated.");
    if (gmail)
        limitations.push("Gmail attachment identifiers attribute delivery through a mailbox, not authorship of the audio content.");
    if (filesystem?.hard_link_count > 1)
        limitations.push("Hardlink count is greater than one; another directory entry may point to the same file inode.");
    if (spotlight?.disabled)
        limitations.push("Spotlight indexing is disabled or unavailable, so mdls/mdfind evidence may be incomplete.");

    if (!quarantine && !urls.length && !downloadedDates.length && !lastUsedDate && !filesystem && !spotlight && !gmail) return null;
    return {
        ...(downloadedDates.length ? { downloaded_dates: downloadedDates } : {}),
        ...(lastUsedDate ? { last_used_date: lastUsedDate } : {}),
        ...(urls.length ? { source_urls: urls } : {}),
        ...(quarantine ? { quarantine } : {}),
        ...(gmail ? { gmail } : {}),
        ...(filesystem ? { filesystem } : {}),
        ...(spotlight ? { spotlight } : {}),
        limitations,
    };
}

/** Extracts HTTP(S) URLs and strips common plist/shell delimiters. */
function extractUrls(text) {
    const matches = text.match(/https?:\/\/[^\s"'<>\])]+/g) || [];
    return [...new Set(matches.map((url) => url.replace(/[.,;]+$/, "")))];
}

/** Parses attribution URLs without redacting query parameters. */
function parseAttributionUrl(rawUrl) {
    try {
        const url = new URL(rawUrl);
        const params = {};
        const queryPairs = [];
        for (const [key, value] of url.searchParams.entries()) {
            queryPairs.push({ key, value });
            if (params[key] === undefined) {
                params[key] = value;
            } else if (Array.isArray(params[key])) {
                params[key].push(value);
            } else {
                params[key] = [params[key], value];
            }
        }
        return {
            url: rawUrl,
            scheme: url.protocol.replace(/:$/, ""),
            host: url.host,
            path: url.pathname,
            ...(url.search ? { query: url.search.slice(1) } : {}),
            ...(Object.keys(params).length ? { params } : {}),
            ...(queryPairs.length ? { query_pairs: queryPairs } : {}),
        };
    } catch {
        return { raw: rawUrl.slice(0, 200), parse_error: true };
    }
}

/** Parses macOS quarantine xattr text. */
function parseMacQuarantine(text) {
    const match = text.match(/\b([0-9a-fA-F]{4});([0-9a-fA-F]{8});([^;\n]+);([0-9A-Fa-f-]{36})\b/);
    if (!match) return null;
    const seconds = parseInt(match[2], 16);
    return {
        flags: match[1],
        timestamp_hex: match[2],
        timestamp_iso: Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null,
        agent: match[3],
        event_uuid: match[4],
    };
}

/** Extracts plutil-style timestamps with numeric UTC offsets. */
function extractOffsetDates(text) {
    const dates = [];
    const re = /\b(20\d{2})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)? ([+-]\d{4})\b/g;
    for (const match of text.matchAll(re)) {
        const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${match[7] || ""}${match[8].slice(0, 3)}:${match[8].slice(3)}`;
        const date = new Date(iso);
        dates.push({
            value: match[0],
            iso: Number.isNaN(date.getTime()) ? null : date.toISOString(),
        });
    }
    return dates;
}

/** Parses macOS com.apple.lastuseddate#PS raw little-endian seconds/nanoseconds. */
function parseMacLastUsedDate(text) {
    const match = text.match(/(?:lastuseddate#PS|lastuseddate).*?([0-9a-fA-F]{32})/s);
    if (!match) return null;
    const bytes = match[1].match(/[0-9a-fA-F]{2}/g).map((byte) => parseInt(byte, 16));
    const seconds = readLe64Number(bytes, 0);
    const nanos = readLe64Number(bytes, 8);
    if (!Number.isFinite(seconds)) return { raw_hex: match[1] };
    return {
        raw_hex: match[1],
        seconds,
        nanoseconds: Number.isFinite(nanos) ? nanos : null,
        timestamp_iso: new Date(seconds * 1000 + Math.floor((nanos || 0) / 1000000)).toISOString(),
    };
}

/** Parses stat-style filesystem context when pasted into the sidecar field. */
function parseFilesystemContext(text) {
    const result = {};
    const links = text.match(/\b(?:Links:|links=)\s*(\d+)\b/i);
    const inode = text.match(/\b(?:Inode:|inode=)\s*(\d+)\b/i);
    const size = text.match(/\b(?:Size:|size=)\s*(\d+)\b/i);
    if (links) result.hard_link_count = Number(links[1]);
    if (inode) result.inode = inode[1];
    if (size) result.size = Number(size[1]);
    for (const [field, re] of [
        ["access", /\bAccess:\s*([^\n]+)/i],
        ["modify", /\bModify:\s*([^\n]+)/i],
        ["change", /\bChange:\s*([^\n]+)/i],
        ["birth", /\bBirth:\s*([^\n]+)/i],
    ]) {
        const match = text.match(re);
        if (match) result[`${field}_time`] = match[1].trim();
    }
    return Object.keys(result).length ? result : null;
}

/** Notes Spotlight availability from mdls/mdfind/mdutil snippets. */
function parseSpotlightStatus(text) {
    const lower = text.toLowerCase();
    if (lower.includes("spotlight server is disabled"))
        return { disabled: true, evidence: "Spotlight server is disabled" };
    if (/mdls.*could not find|could not find .*\.m4a/i.test(text))
        return { unavailable: true, evidence: "mdls could not find the file" };
    return null;
}

/** Reads a JSON-safe unsigned little-endian 64-bit integer. */
function readLe64Number(bytes, off) {
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[off + i] || 0);
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : Number.NaN;
}

/** Extracts Gmail attachment/message correlation clues from parsed URLs. */
function parseGmailClues(urls) {
    const attachment = urls.find((url) => url.host === "mail-attachment.googleusercontent.com");
    const sourcePage = urls.find((url) => url.host === "mail.google.com");
    if (!attachment && !sourcePage) return null;
    return {
        ...(sourcePage ? { source_page: sourcePage } : {}),
        ...(attachment ? {
            attachment_url: attachment,
            permmsgid: attachment.params?.permmsgid || null,
            thread_id: attachment.params?.th || null,
            account_key: attachment.params?.ik || null,
            attachment_id: attachment.params?.attid || null,
        } : {}),
    };
}

/** Ensures the forensic report skeleton exists for older or partial callers. */
function ensureForensic(report) {
    if (!report.forensic) report.forensic = {};
    if (!report.forensic.attribution_summary)
        report.forensic.attribution_summary = { signals: [], limitations: [] };
    if (!report.forensic.attribution_summary.signals) report.forensic.attribution_summary.signals = [];
    if (!report.forensic.attribution_summary.limitations) report.forensic.attribution_summary.limitations = [];
    if (!report.detections.forensic_systems) report.detections.forensic_systems = [];
    return report.forensic;
}

/** Local pushUnique to keep operation-side helpers self-contained. */
function pushUniqueLocal(target, value) {
    if (value && !target.includes(value)) target.push(value);
}

/** Removes empty/default placeholders so output contains extracted metadata only. */
function compactReport(report) {
    if (report.provenance?.c2pa && !report.provenance.c2pa.present) {
        delete report.provenance.c2pa;
    } else if (report.provenance?.c2pa) {
        delete report.provenance.c2pa.present;
    }
    compactId3v2(report);
    return pruneEmpty(report) || {};
}

/** Compacts parser diagnostics and carrier-only C2PA frames in final ID3v2 output. */
function compactId3v2(report) {
    const id3v2 = report.tags?.raw?.id3v2;
    if (!id3v2) return;

    if (id3v2.header && !id3v2.header.extended_header) delete id3v2.header;
    if (!Array.isArray(id3v2.frames)) return;

    id3v2.frames = id3v2.frames
        .map((frame) => {
            const compact = { ...frame };
            if (isTypedId3v2Frame(compact) && !compact.decoded?.warning) delete compact.decoded;
            if (isC2paCarrierFrame(compact)) {
                compact.geob = {
                    mimeType: compact.geob?.mimeType || null,
                    filename: compact.geob?.filename || null,
                    description: compact.geob?.description || null,
                    object_bytes: compact.geob?.object_bytes ?? null,
                };
            }
            return compact;
        });
}

/** Returns true when the frame is already represented in a typed ID3v2 section. */
function isTypedId3v2Frame(frame) {
    return /^(APIC|PIC|PRIV|UFID|UFI|WXXX|WXX|USLT|ULT|POPM|POP)$/i.test(frame.id) ||
        (frame.id?.[0] === "W" && frame.id !== "WXX" && frame.id !== "WXXX");
}

/** Returns true for raw carrier frames whose decoded metadata is emitted under provenance.c2pa. */
function isC2paCarrierFrame(frame) {
    const mimeType = frame.geob?.mimeType || "";
    return !!frame.geob?.object_jumbf || /c2pa|jumbf/i.test(mimeType);
}

/** Recursively removes null, undefined, empty arrays, and empty objects. */
function pruneEmpty(value) {
    if (value === null || value === undefined) return undefined;
    if (Array.isArray(value)) {
        const items = value.map((item) => pruneEmpty(item)).filter((item) => item !== undefined);
        return items.length ? items : undefined;
    }
    if (typeof value === "object") {
        const result = {};
        for (const [key, child] of Object.entries(value)) {
            const pruned = pruneEmpty(child);
            if (pruned !== undefined) result[key] = pruned;
        }
        return Object.keys(result).length ? result : undefined;
    }
    return value;
}

export default ExtractAudioMetadata;
