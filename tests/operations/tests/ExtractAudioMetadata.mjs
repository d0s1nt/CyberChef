/**
 * Extract Audio Metadata operation tests.
 *
 * @author d0s1nt
 * @copyright Crown Copyright 2025
 * @license Apache-2.0
 */
import TestRegister from "../../lib/TestRegister.mjs";
import {
    MP3_HEX, WAV_HEX, FLAC_HEX, AAC_HEX,
    AC3_HEX, OGG_HEX, OPUS_HEX, WMA_HEX,
    M4A_HEX, AIFF_HEX
} from "../../samples/Audio.mjs";

const asciiBytes = (s) => Array.from(s, (ch) => ch.charCodeAt(0));
const utf16beBytes = (s) => Array.from(s, (ch) => {
    const code = ch.charCodeAt(0);
    return [code >> 8, code & 0xff];
}).flat();
const bytesToHex = (bytes) => bytes.map((x) => x.toString(16).padStart(2, "0")).join("");
const bytesToBase64 = (bytes) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const out = [];
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i], b = bytes[i + 1] ?? 0, c = bytes[i + 2] ?? 0;
        const n = (a << 16) | (b << 8) | c;
        out.push(alphabet[(n >> 18) & 63], alphabet[(n >> 12) & 63], i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : "=", i + 2 < bytes.length ? alphabet[n & 63] : "=");
    }
    return out.join("");
};
const synchsafe = (n) => [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
const id3v23Frame = (id, data) => [
    ...asciiBytes(id),
    (data.length >>> 24) & 0xff, (data.length >>> 16) & 0xff, (data.length >>> 8) & 0xff, data.length & 0xff,
    0x00, 0x00,
    ...data,
];
const id3v23Tag = (frames, flags = 0, prefix = []) => {
    const body = [...prefix, ...frames.flat()];
    return bytesToHex([...asciiBytes("ID3"), 0x03, 0x00, flags, ...synchsafe(body.length), ...body]);
};
const id3v22Frame = (id, data) => [
    ...asciiBytes(id),
    (data.length >>> 16) & 0xff, (data.length >>> 8) & 0xff, data.length & 0xff,
    ...data,
];
const id3v22Tag = (frames) => {
    const body = frames.flat();
    return bytesToHex([...asciiBytes("ID3"), 0x02, 0x00, 0x00, ...synchsafe(body.length), ...body]);
};
const be32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const be16 = (n) => [(n >>> 8) & 0xff, n & 0xff];
const be24 = (n) => [(n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le16 = (n) => [n & 0xff, (n >>> 8) & 0xff];
const le32 = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const le64 = (n) => {
    let value = BigInt(n);
    const out = [];
    for (let i = 0; i < 8; i++) {
        out.push(Number(value & 0xffn));
        value >>= 8n;
    }
    return out;
};
const s16le = (n) => le16(n < 0 ? n + 0x10000 : n);
const utf16leBytes = (s) => Array.from(s, (ch) => {
    const code = ch.charCodeAt(0);
    return [code & 0xff, code >> 8];
}).flat();
const evenPadded = (payload) => payload.length % 2 ? [...payload, 0x00] : payload;
const riffChunk = (id, payload) => [...asciiBytes(id), ...le32(payload.length), ...evenPadded(payload)];
const fixedAscii = (s, size) => [...asciiBytes(s).slice(0, size), ...Array(Math.max(0, size - s.length)).fill(0)];
const wavFile = (chunks) => {
    const body = [...asciiBytes("WAVE"), ...chunks.flat()];
    return bytesToHex([...asciiBytes("RIFF"), ...le32(body.length), ...body]);
};
const aiffChunk = (id, payload) => [...asciiBytes(id), ...be32(payload.length), ...evenPadded(payload)];
const aiffFile = (chunks) => {
    const body = [...asciiBytes("AIFF"), ...chunks.flat()];
    return bytesToHex([...asciiBytes("FORM"), ...be32(body.length), ...body]);
};
const asfObject = (guidPrefix, payload) => [...guidPrefix, ...Array(12).fill(0), ...le64(24 + payload.length), ...payload];
const asfFile = (objects) => {
    const body = objects.flat();
    return bytesToHex([
        0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
        0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
        ...le64(30 + body.length),
        ...le32(objects.length),
        0x01, 0x02,
        ...body,
    ]);
};
const asfContentDescriptionObject = ({ title = "", author = "", copyright = "", description = "", rating = "" }) => {
    const fields = [title, author, copyright, description, rating].map(utf16leBytes);
    return asfObject(
        [0x33, 0x26, 0xb2, 0x75],
        [...fields.flatMap((field) => le16(field.length)), ...fields.flat()]
    );
};
const mp4Atom = (type, payload) => [...be32(payload.length + 8), ...asciiBytes(type), ...payload];
const mp4RawAtom = (typeBytes, payload) => [...be32(payload.length + 8), ...typeBytes, ...payload];
const mp4FullAtom = (type, payload, version = 0, flags = [0, 0, 0]) => mp4Atom(type, [version, ...flags, ...payload]);
const mp4DataAtomTyped = (dataType, payload) => mp4Atom("data", [
    ...be32(dataType),
    0x00, 0x00, 0x00, 0x00,
    ...payload,
]);
const mp4DataAtom = (value) => mp4DataAtomTyped(1, asciiBytes(value));
const mp4TextChild = (type, value) => mp4Atom(type, [0x00, 0x00, 0x00, 0x00, ...asciiBytes(value)]);
const mp4Descriptor = (tag, payload) => [tag, payload.length, ...payload];
const pngChunk = (type, payload) => [...be32(payload.length), ...asciiBytes(type), ...payload, 0x00, 0x00, 0x00, 0x00];
const pngTextImage = (key, value) => [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...pngChunk("IHDR", [...be32(1), ...be32(1), 8, 2, 0, 0, 0]),
    ...pngChunk("tEXt", [...asciiBytes(key), 0x00, ...asciiBytes(value)]),
    ...pngChunk("IEND", []),
];
const tiffExifImage = () => {
    const ifd0Count = 6, exifCount = 2, gpsCount = 6;
    const ifd0Off = 8;
    const exifOff = ifd0Off + 2 + ifd0Count * 12 + 4;
    const gpsOff = exifOff + 2 + exifCount * 12 + 4;
    const dataOff = gpsOff + 2 + gpsCount * 12 + 4;
    const data = [];
    const put = (payload) => {
        const off = dataOff + data.length;
        data.push(...payload);
        return off;
    };
    const asciiEntry = (tag, text) => ({ tag, type: 2, count: text.length + 1, payload: [...asciiBytes(text), 0x00] });
    const rationalEntry = (tag, values) => ({ tag, type: 5, count: values.length, payload: values.flatMap(([n, d]) => [...le32(n), ...le32(d)]) });
    const entryBytes = (entry) => {
        const size = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8 }[entry.type] * entry.count;
        const payload = entry.payload || (entry.type === 1 ? [entry.value] : entry.type === 3 ? le16(entry.value) : le32(entry.value));
        const valueBytes = size <= 4 ? [...payload, ...Array(4 - payload.length).fill(0)] : le32(put(payload));
        return [...le16(entry.tag), ...le16(entry.type), ...le32(entry.count), ...valueBytes];
    };
    const ifd = (entries) => [...le16(entries.length), ...entries.flatMap(entryBytes), ...le32(0)];
    return [
        0x49, 0x49, 0x2a, 0x00, ...le32(ifd0Off),
        ...ifd([
            asciiEntry(0x010f, "TestCam"),
            asciiEntry(0x0110, "Model X"),
            asciiEntry(0x0131, "ForensicApp"),
            asciiEntry(0x0132, "2026:06:17 12:00:00"),
            { tag: 0x8769, type: 4, count: 1, value: exifOff },
            { tag: 0x8825, type: 4, count: 1, value: gpsOff },
        ]),
        ...ifd([
            asciiEntry(0x9003, "2026:06:17 11:59:58"),
            { tag: 0x8827, type: 3, count: 1, value: 200 },
        ]),
        ...ifd([
            asciiEntry(0x0001, "N"),
            rationalEntry(0x0002, [[51, 1], [30, 1], [0, 1]]),
            asciiEntry(0x0003, "W"),
            rationalEntry(0x0004, [[0, 1], [7, 1], [12, 1]]),
            { tag: 0x0005, type: 1, count: 1, value: 0 },
            rationalEntry(0x0006, [[35, 1]]),
        ]),
        ...data,
    ];
};
const jpegExifImage = () => {
    const exif = [...asciiBytes("Exif"), 0x00, 0x00, ...tiffExifImage()];
    return [0xff, 0xd8, 0xff, 0xe1, ...be16(exif.length + 2), ...exif, 0xff, 0xd9];
};
const flacPicture = (mime, image, desc = "Cover") => [
    ...be32(3), ...be32(mime.length), ...asciiBytes(mime),
    ...be32(desc.length), ...asciiBytes(desc),
    ...be32(1), ...be32(1), ...be32(8), ...be32(0),
    ...be32(image.length), ...image,
];
const flacBlock = (type, payload, isLast = false) => [(isLast ? 0x80 : 0x00) | type, ...be24(payload.length), ...payload];
const ebmlSize = (n) => {
    if (n < 0x7f) return [0x80 | n];
    if (n < 0x3fff) return [0x40 | (n >> 8), n & 0xff];
    if (n < 0x1fffff) return [0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff];
    return [0x10 | (n >> 24), (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
};
const ebmlElement = (id, payload) => [...id, ...ebmlSize(payload.length), ...payload];
const uintBytes = (n) => {
    const out = [];
    let v = n;
    do {
        out.unshift(v & 0xff);
        v >>>= 8;
    } while (v);
    return out;
};
const float64be = (n) => {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, n, false);
    return Array.from(bytes);
};
const ebmlUInt = (id, n) => ebmlElement(id, uintBytes(n));
const ebmlText = (id, s) => ebmlElement(id, asciiBytes(s));
const ebmlFloat = (id, n) => ebmlElement(id, float64be(n));
const AAC_LC_MONO_ESDS = mp4FullAtom("esds", [
    ...mp4Descriptor(0x03, [
        ...be16(1), 0x00,
        ...mp4Descriptor(0x04, [
            0x40, 0x14, 0x00, 0x00, 0x00, ...be32(63112), ...be32(63112),
            ...mp4Descriptor(0x05, [0x11, 0x88]),
        ]),
    ]),
]);
const vorbisCommentBytes = (vendor, comments) => [
    ...le32(vendor.length), ...asciiBytes(vendor),
    ...le32(comments.length),
    ...comments.flatMap((comment) => [...le32(comment.length), ...asciiBytes(comment)]),
];
const cborText = (s) => s.length < 24 ? [0x60 + s.length, ...asciiBytes(s)] : [0x78, s.length, ...asciiBytes(s)];
const cborMap = (entries) => [
    0xa0 + entries.length,
    ...entries.flatMap(([key, value]) => [...cborText(key), ...(typeof value === "string" ? cborText(value) : value)]),
];
const c2paContentTypeUuid = (code) => [...asciiBytes(code), 0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
const jumbfDescription = (label, contentType = "c2pa") => mp4Atom("jumd", [...c2paContentTypeUuid(contentType), 0x03, ...asciiBytes(label), 0x00]);
const jumbfSuperbox = (label, children, contentType = "c2pa") => mp4Atom("jumb", [...jumbfDescription(label, contentType), ...children.flat()]);
const ELEVENLABS_METADATA = JSON.stringify({
    provider: "ElevenLabs",
    "model_id": "eleven_multilingual_v2",
    "voice_id": "Rachel",
});
const ELEVENLABS_MP3_HEX = id3v23Tag([
    id3v23Frame("TXXX", [0x03, ...asciiBytes("elevenlabs_metadata"), 0x00, ...asciiBytes(ELEVENLABS_METADATA)]),
    id3v23Frame("PRIV", [...asciiBytes("com.elevenlabs.metadata"), 0x00, ...asciiBytes(ELEVENLABS_METADATA)]),
]);
const ENCODED_ELEVENLABS_BASE64 = "eyJwcm92aWRlciI6IkVsZXZlbkxhYnMiLCJ2b2ljZV9pZCI6IlJhY2hlbCJ9";
const ENCODED_ELEVENLABS_HEX = "7b2270726f7669646572223a22456c6576656e4c616273222c22766f6963655f6964223a2252616368656c227d";
const CHAINED_ENCODED_ELEVENLABS = "N2IyMjcwNzI2Zjc2Njk2NDY1NzIyMjNhMjI0NTZjNjU3NjY1NmU0YzYxNjI3MzIyMmMyMjc2NmY2OTYzNjU1ZjY5NjQyMjNhMjI1MjYxNjM2ODY1NmMyMjdk";
const PNG_CHAINED_TEXT = pngTextImage("Comment", CHAINED_ENCODED_ELEVENLABS);
const CHAINED_RIFF_INFO_WAV_HEX = wavFile([
    riffChunk("LIST", [
        ...asciiBytes("INFO"),
        ...riffChunk("ICMT", asciiBytes(CHAINED_ENCODED_ELEVENLABS)),
    ]),
]);
const CHAINED_OGG_HEX = bytesToHex([
    ...asciiBytes("OggS"), 0x00, 0x00, 0x00, 0x00,
    ...asciiBytes("OpusTags"),
    ...vorbisCommentBytes("test-vendor", [`METADATA=${CHAINED_ENCODED_ELEVENLABS}`]),
]);
const CHAINED_ASF_WMA_HEX = asfFile([
    asfContentDescriptionObject({ title: CHAINED_ENCODED_ELEVENLABS }),
]);
const ENCODED_ELEVENLABS_MP3_HEX = id3v23Tag([
    id3v23Frame("TXXX", [0x03, ...asciiBytes("base64_metadata"), 0x00, ...asciiBytes(ENCODED_ELEVENLABS_BASE64)]),
    id3v23Frame("TXXX", [0x03, ...asciiBytes("hex_metadata"), 0x00, ...asciiBytes(ENCODED_ELEVENLABS_HEX)]),
]);
const CHAINED_ENCODED_ELEVENLABS_MP3_HEX = id3v23Tag([
    id3v23Frame("TXXX", [0x03, ...asciiBytes("base64_hex_json_metadata"), 0x00, ...asciiBytes(CHAINED_ENCODED_ELEVENLABS)]),
]);
const STANDARD_TEXT_ELEVENLABS_MP3_HEX = id3v23Tag([
    id3v23Frame("TIT2", [0x03, ...asciiBytes("ElevenLabs Standard Text")]),
]);
const GEOB_ELEVENLABS_MP3_HEX = id3v23Tag([
    id3v23Frame("GEOB", [
        0x03, ...asciiBytes("application/json"), 0x00,
        ...asciiBytes("metadata.json"), 0x00,
        ...asciiBytes("ElevenLabs object"), 0x00,
        ...asciiBytes(ELEVENLABS_METADATA),
    ]),
]);
const C2PA_JUMBF_GEOB_MP3_HEX = id3v23Tag([
    id3v23Frame("GEOB", [
        0x03, ...asciiBytes("application/x-c2pa-manifest-store"), 0x00,
        ...asciiBytes("c2pa"), 0x00,
        ...asciiBytes("c2pa manifest store"), 0x00,
        ...jumbfSuperbox("c2pa", [
            jumbfSuperbox("urn:c2pa:test-manifest", [
                jumbfSuperbox("c2pa.assertions", [
                    jumbfSuperbox("c2pa.actions.v2", [
                        mp4Atom("cbor", cborMap([
                            ["softwareAgent", "ElevenLabs"],
                            ["digitalSourceType", "trainedAlgorithmicMedia"],
                        ])),
                    ], "cbor"),
                    jumbfSuperbox("stds.schema-org.CreativeWork", [
                        mp4Atom("json", asciiBytes(JSON.stringify({ "claim_generator": "ElevenLabs Test Generator" }))),
                    ], "json"),
                ]),
            ]),
        ]),
    ]),
]);
const RICH_ID3_MP3_HEX = id3v23Tag([
    id3v23Frame("APIC", [0x03, ...asciiBytes("image/jpeg"), 0x00, 0x03, ...asciiBytes("Front cover"), 0x00, 0xff, 0xd8, 0xff, 0xdb, 0x00]),
    id3v23Frame("WOAR", asciiBytes("https://artist.example/profile")),
    id3v23Frame("USLT", [0x03, ...asciiBytes("eng"), ...asciiBytes("Transcript"), 0x00, ...asciiBytes("Hello lyric line")]),
    id3v23Frame("POPM", [...asciiBytes("user@example.com"), 0x00, 196, 0x00, 0x00, 0x00, 0x05]),
]);
const APIC_PNG_METADATA_MP3_HEX = id3v23Tag([
    id3v23Frame("APIC", [0x03, ...asciiBytes("image/png"), 0x00, 0x03, ...asciiBytes("PNG cover"), 0x00, ...PNG_CHAINED_TEXT]),
]);
const APIC_JPEG_EXIF_MP3_HEX = id3v23Tag([
    id3v23Frame("APIC", [0x03, ...asciiBytes("image/jpeg"), 0x00, 0x03, ...asciiBytes("EXIF cover"), 0x00, ...jpegExifImage()]),
]);
const EXTENDED_HEADER_MP3_HEX = id3v23Tag([
    id3v23Frame("TIT2", [0x03, ...asciiBytes("Extended Header Song")]),
], 0x40, [
    ...be32(6),
    0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
]);
const ID3V22_MP3_HEX = id3v22Tag([
    id3v22Frame("TT2", [0x03, ...asciiBytes("Legacy Song")]),
    id3v22Frame("WAR", asciiBytes("https://legacy.example/artist")),
    id3v22Frame("PIC", [0x03, ...asciiBytes("JPG"), 0x03, ...asciiBytes("Legacy cover"), 0x00, 0xff, 0xd8, 0xff, 0xdb]),
]);
const ELEVENLABS_OGG_HEX = bytesToHex([
    ...asciiBytes("OggS"), 0x00, 0x00, 0x00, 0x00,
    ...asciiBytes("OpusTags"),
    ...vorbisCommentBytes("test-vendor", ["PROVIDER=ElevenLabs", "MODEL=eleven_multilingual_v2"]),
]);
const VORBIS_PICTURE_OGG_HEX = bytesToHex([
    ...asciiBytes("OggS"), 0x00, 0x00, 0x00, 0x00,
    ...asciiBytes("OpusTags"),
    ...vorbisCommentBytes("test-vendor", [`METADATA_BLOCK_PICTURE=${bytesToBase64(flacPicture("image/png", PNG_CHAINED_TEXT))}`]),
]);
const FLAC_PICTURE_HEX = bytesToHex([
    ...asciiBytes("fLaC"),
    ...flacBlock(6, flacPicture("image/png", PNG_CHAINED_TEXT), true),
]);
const NESTED_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4Atom("ilst", [
                    ...mp4Atom("\xa9nam", [...mp4DataAtom("Nested Song")]),
                    ...mp4Atom("\xa9ART", [...mp4DataAtom("Nested Artist")]),
                ]),
            ]),
        ]),
    ]),
]);
const CHAINED_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4Atom("ilst", [
                    ...mp4Atom("\xa9cmt", [...mp4DataAtom(CHAINED_ENCODED_ELEVENLABS)]),
                ]),
            ]),
        ]),
    ]),
]);
const COVER_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4Atom("ilst", [
                    ...mp4Atom("covr", [...mp4DataAtomTyped(13, [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])]),
                ]),
            ]),
        ]),
    ]),
]);
const PNG_COVER_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4Atom("ilst", [
                    ...mp4Atom("covr", [...mp4DataAtomTyped(14, PNG_CHAINED_TEXT)]),
                ]),
            ]),
        ]),
    ]),
]);
const CHAINED_AIFF_HEX = aiffFile([
    aiffChunk("NAME", asciiBytes(CHAINED_ENCODED_ELEVENLABS)),
]);
const BWF_BEXT_FORENSIC_HEX = wavFile([
    riffChunk("bext", [
        ...fixedAscii("Field recorder take", 256),
        ...fixedAscii("Unit42", 32),
        ...fixedAscii("ORIGREF123", 32),
        ...fixedAscii("2026-06-17", 10),
        ...fixedAscii("12:34:56", 8),
        ...le32(48000), ...le32(0),
        ...le16(2),
        ...Array.from({ length: 64 }, (_, i) => i + 1),
        ...s16le(-2300), ...s16le(850), ...s16le(-120), ...s16le(-1800), ...s16le(-2000),
        ...Array(180).fill(0),
        ...asciiBytes("A=PCM,F=48000,W=24,M=stereo,T=Unit42;"),
    ]),
]);
const ASF_TECHNICAL_WMA_HEX = asfFile([
    asfObject([0x8c, 0xab, 0xdc, 0xa1], [
        ...Array(16).fill(0x11),
        ...le64(123456),
        ...le64(116444736000000000n + 10000000n),
        ...le64(12),
        ...le64(110000000),
        ...le64(100000000),
        ...le64(1000),
        ...le32(2),
        ...le32(4096),
        ...le32(4096),
        ...le32(192000),
    ]),
    asfObject([0xb7, 0xdc, 0x07, 0x91], [
        0x40, 0x9e, 0x69, 0xf8, ...Array(12).fill(0),
        ...Array(16).fill(0),
        ...le64(0),
        ...le32(18),
        ...le32(0),
        ...le16(1),
        ...le32(0),
    ]),
]);
const ITUNSMPB_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4FullAtom("hdlr", [
                    ...be32(0), ...asciiBytes("mdir"), ...asciiBytes("appl"), ...be32(0), ...be32(0), ...asciiBytes("Metadata"), 0x00,
                ]),
                ...mp4Atom("ilst", [
                    ...mp4Atom("----", [
                        ...mp4TextChild("mean", "com.apple.iTunes"),
                        ...mp4TextChild("name", "iTunSMPB"),
                        ...mp4DataAtom("00000000 00000840 00000140 0000000000053E80 00000000 00000000 00000000 00000000"),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);
const MDTA_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4FullAtom("keys", [
                    ...be32(1),
                    ...mp4RawAtom(asciiBytes("mdta"), asciiBytes("com.elevenlabs.metadata")),
                ]),
                ...mp4Atom("ilst", [
                    ...mp4RawAtom([0x00, 0x00, 0x00, 0x01], [...mp4DataAtom(ELEVENLABS_METADATA)]),
                ]),
            ]),
        ]),
    ]),
]);
const XMP_MP4_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("isom"), 0x00, 0x00, 0x00, 0x00, ...asciiBytes("isom")]),
    ...mp4Atom("XMP_", asciiBytes("<x:xmpmeta><rdf:Description>ElevenLabs XMP</rdf:Description></x:xmpmeta>")),
]);
const HOST_PROVENANCE_SIDECAR = [
    "com.apple.metadata:kMDItemWhereFroms:",
    "https://mail-attachment.googleusercontent.com/attachment/u/0/?ui=2&ik=9322f8b905&attid=0.1&permmsgid=msg-f:1866969421726938517&th=19e8cecc248cf595&view=att&disp=safe&saddbat=SECRET",
    "https://mail.google.com/",
    "com.apple.metadata:kMDItemDownloadedDate:",
    "2026-06-03 10:12:27.490751 +0000",
    "com.apple.lastuseddate#PS: 0bfe1f6a00000000a6ae6b2500000000",
    "com.apple.quarantine: 0083;6a1ffe0b;Safari;2F258344-4444-4A3E-87FB-76417C2F4DCF",
    "  Size: 118325       FileType: Regular File",
    "Device: 1,16   Inode: 80965258    Links: 2",
    "Spotlight server is disabled.",
].join("\n");
const QUICKTIME_UDTA_LOCATION_MOV_HEX = bytesToHex([
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("\xa9xyz", [...be16("+51.5000-000.1200/".length), ...be16(0), ...asciiBytes("+51.5000-000.1200/")]),
            ...mp4Atom("\xa9too", [...be16("iPhone 16 Pro".length), ...be16(0), ...asciiBytes("iPhone 16 Pro")]),
        ]),
    ]),
]);
const UTF16_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4Atom("ilst", [
                    ...mp4Atom("\xa9nam", [...mp4DataAtomTyped(2, utf16beBytes("UTF16 Song"))]),
                ]),
            ]),
        ]),
    ]),
]);
const RICH_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x02, 0x00, ...asciiBytes("M4A "), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4Atom("udta", [
            ...mp4Atom("meta", [
                0x00, 0x00, 0x00, 0x00,
                ...mp4Atom("ilst", [
                    ...mp4Atom("trkn", [...mp4DataAtomTyped(0, [0x00, 0x00, 0x00, 0x02, 0x00, 0x09, 0x00, 0x00])]),
                    ...mp4Atom("tmpo", [...mp4DataAtomTyped(21, [0x78])]),
                    ...mp4Atom("covr", [...mp4DataAtomTyped(14, [0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00])]),
                    ...mp4Atom("----", [
                        ...mp4TextChild("mean", "com.apple.iTunes"),
                        ...mp4TextChild("name", "ELEVENLABS_METADATA"),
                        ...mp4DataAtom(ELEVENLABS_METADATA),
                    ]),
                ]),
            ]),
        ]),
    ]),
]);
const TECHNICAL_M4A_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("M4A "), 0x00, 0x00, 0x00, 0x00, ...asciiBytes("M4A "), ...asciiBytes("mp42"), ...asciiBytes("isom")]),
    ...mp4Atom("moov", [
        ...mp4FullAtom("mvhd", [
            ...be32(3842097530), ...be32(3842097530), ...be32(48000), ...be32(346112),
        ]),
        ...mp4Atom("trak", [
            ...mp4FullAtom("tkhd", [
                ...be32(3842097530), ...be32(3842097530), ...be32(1), ...be32(0), ...be32(346112),
                ...be32(0), ...be32(0), ...be16(0), ...be16(0), ...be16(0x0100), ...be16(0),
            ]),
            ...mp4Atom("mdia", [
                ...mp4FullAtom("mdhd", [
                    ...be32(3842097530), ...be32(3842097530), ...be32(48000), ...be32(346112),
                    ...be16(0x15c7), ...be16(0),
                ]),
                ...mp4FullAtom("hdlr", [
                    ...be32(0), ...asciiBytes("soun"), ...be32(0), ...be32(0), ...be32(0), ...asciiBytes("SoundHandler"), 0x00,
                ]),
                ...mp4Atom("minf", [
                    ...mp4FullAtom("smhd", [...be16(0), ...be16(0)]),
                    ...mp4Atom("stbl", [
                        ...mp4FullAtom("stsd", [
                            ...be32(1),
                            ...be32(36 + AAC_LC_MONO_ESDS.length), ...asciiBytes("mp4a"),
                            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, ...be16(1),
                            ...be16(0), ...be16(0), ...be32(0),
                            ...be16(2), ...be16(16), ...be16(0), ...be16(0), ...be32(48000 << 16),
                            ...AAC_LC_MONO_ESDS,
                        ]),
                        ...mp4FullAtom("stts", [...be32(1), ...be32(338), ...be32(1024)]),
                        ...mp4FullAtom("stsc", [...be32(1), ...be32(1), ...be32(338), ...be32(1)]),
                        ...mp4FullAtom("stsz", [...be32(1), ...be32(338)]),
                        ...mp4FullAtom("stco", [...be32(1), ...be32(317)]),
                    ]),
                ]),
            ]),
        ]),
    ]),
    ...mp4Atom("free", new Array(16).fill(0x00)),
    ...mp4Atom("mdat", new Array(338).fill(0x55)),
]);
const TECHNICAL_MP4_VIDEO_HEX = bytesToHex([
    ...mp4Atom("ftyp", [...asciiBytes("isom"), 0x00, 0x00, 0x00, 0x00, ...asciiBytes("isom"), ...asciiBytes("mp42")]),
    ...mp4Atom("moov", [
        ...mp4FullAtom("mvhd", [
            ...be32(3842097530), ...be32(3842097530), ...be32(90000), ...be32(180000),
        ]),
        ...mp4Atom("trak", [
            ...mp4FullAtom("tkhd", [
                ...be32(3842097530), ...be32(3842097530), ...be32(1), ...be32(0), ...be32(180000),
                ...be32(0), ...be32(0), ...be16(0), ...be16(0), ...be16(0), ...be16(0),
            ]),
            ...mp4Atom("mdia", [
                ...mp4FullAtom("mdhd", [
                    ...be32(3842097530), ...be32(3842097530), ...be32(90000), ...be32(180000),
                    ...be16(0x15c7), ...be16(0),
                ]),
                ...mp4FullAtom("hdlr", [
                    ...be32(0), ...asciiBytes("vide"), ...be32(0), ...be32(0), ...be32(0), ...asciiBytes("VideoHandler"), 0x00,
                ]),
                ...mp4Atom("minf", [
                    ...mp4Atom("stbl", [
                        ...mp4FullAtom("stsd", [
                            ...be32(1),
                            ...be32(86), ...asciiBytes("avc1"),
                            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, ...be16(1),
                            ...be16(0), ...be16(0), ...be32(0), ...be32(0), ...be32(0),
                            ...be16(1920), ...be16(1080), ...be32(72 << 16), ...be32(72 << 16),
                            ...be32(0), ...be16(1), 0x04, ...asciiBytes("avc1"), ...Array(27).fill(0),
                            ...be16(24), ...be16(0xffff),
                        ]),
                    ]),
                ]),
            ]),
        ]),
    ]),
    ...mp4Atom("mdat", new Array(1024).fill(0x55)),
]);
const AVI_HEADERS_HEX = (() => {
    const avih = [
        ...le32(33333), ...le32(120000), ...le32(0), ...le32(0x10), ...le32(300), ...le32(0), ...le32(2), ...le32(0),
        ...le32(1920), ...le32(1080), ...Array(16).fill(0),
    ];
    const videoStrh = [
        ...asciiBytes("vids"), ...asciiBytes("avc1"), ...le32(0), ...le16(0), ...le16(0), ...le32(0),
        ...le32(1), ...le32(30), ...le32(0), ...le32(300), ...le32(0), ...le32(0xffffffff), ...le32(0),
        ...le16(0), ...le16(0), ...le16(1920), ...le16(1080),
    ];
    const audioStrh = [
        ...asciiBytes("auds"), ...asciiBytes("aac "), ...le32(0), ...le16(0), ...le16(0), ...le32(0),
        ...le32(1024), ...le32(48000), ...le32(0), ...le32(470), ...le32(0), ...le32(0xffffffff), ...le32(0),
        ...le16(0), ...le16(0), ...le16(0), ...le16(0),
    ];
    const hdrl = riffChunk("LIST", [
        ...asciiBytes("hdrl"),
        ...riffChunk("avih", avih),
        ...riffChunk("LIST", [...asciiBytes("strl"), ...riffChunk("strh", videoStrh)]),
        ...riffChunk("LIST", [...asciiBytes("strl"), ...riffChunk("strh", audioStrh)]),
    ]);
    const body = [...asciiBytes("AVI "), ...hdrl];
    return bytesToHex([...asciiBytes("RIFF"), ...le32(body.length), ...body]);
})();
const WEBM_METADATA_HEX = bytesToHex([
    ...ebmlElement([0x1a, 0x45, 0xdf, 0xa3], [
        ...ebmlUInt([0x42, 0x86], 1),
        ...ebmlText([0x42, 0x82], "webm"),
        ...ebmlUInt([0x42, 0x87], 4),
    ]),
    ...ebmlElement([0x18, 0x53, 0x80, 0x67], [
        ...ebmlElement([0x15, 0x49, 0xa9, 0x66], [
            ...ebmlUInt([0x2a, 0xd7, 0xb1], 1000000),
            ...ebmlFloat([0x44, 0x89], 12500),
            ...ebmlText([0x7b, 0xa9], "WebM Title"),
            ...ebmlText([0x4d, 0x80], "CyberChefMux"),
            ...ebmlText([0x57, 0x41], "CyberChefWriter"),
        ]),
        ...ebmlElement([0x16, 0x54, 0xae, 0x6b], [
            ...ebmlElement([0xae], [
                ...ebmlUInt([0xd7], 1),
                ...ebmlUInt([0x73, 0xc5], 101),
                ...ebmlUInt([0x83], 1),
                ...ebmlText([0x86], "V_VP9"),
                ...ebmlText([0x22, 0xb5, 0x9c], "eng"),
                ...ebmlElement([0xe0], [
                    ...ebmlUInt([0xb0], 640),
                    ...ebmlUInt([0xba], 360),
                ]),
            ]),
            ...ebmlElement([0xae], [
                ...ebmlUInt([0xd7], 2),
                ...ebmlUInt([0x83], 2),
                ...ebmlText([0x86], "A_OPUS"),
                ...ebmlText([0x22, 0xb5, 0x9c], "eng"),
                ...ebmlElement([0xe1], [
                    ...ebmlFloat([0xb5], 48000),
                    ...ebmlUInt([0x9f], 2),
                ]),
            ]),
        ]),
        ...ebmlElement([0x12, 0x54, 0xc3, 0x67], [
            ...ebmlElement([0x73, 0x73], [
                ...ebmlElement([0x67, 0xc8], [
                    ...ebmlText([0x45, 0xa3], "COMMENT"),
                    ...ebmlText([0x44, 0x87], ELEVENLABS_METADATA),
                ]),
            ]),
        ]),
        ...ebmlElement([0x19, 0x41, 0xa4, 0x69], [
            ...ebmlElement([0x61, 0xa7], [
                ...ebmlText([0x46, 0x6e], "cover.png"),
                ...ebmlText([0x46, 0x60], "image/png"),
                ...ebmlText([0x46, 0x7e], "Cover art"),
                ...ebmlUInt([0x46, 0xae], 7),
                ...ebmlElement([0x46, 0x5c], PNG_CHAINED_TEXT),
            ]),
        ]),
    ]),
]);

TestRegister.addTests([
    // ---- MP3 ----
    {
        name: "Extract Audio Metadata: MP3 container and MIME",
        input: MP3_HEX,
        expectedMatch: /Container<\/td><td>mp3<\/td>.*MIME<\/td><td>audio\/mpeg<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 common tags (title, artist)",
        input: MP3_HEX,
        expectedMatch: /Title<\/td><td>Galway<\/td>.*Artist<\/td><td>Kevin MacLeod<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 ID3v2 frames (TIT2, TPE1, TSSE)",
        input: MP3_HEX,
        expectedMatch: /ID3v2 Frames.*TIT2.*Galway.*TPE1.*Kevin MacLeod.*TSSE.*Lavf56\.40\.101/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 detections (id3v2)",
        input: MP3_HEX,
        expectedMatch: /Metadata systems<\/td><td>id3v2<\/td>/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 ElevenLabs private metadata",
        input: ELEVENLABS_MP3_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*ID3v2 Private Frames.*com\.elevenlabs\.metadata.*model_id.*eleven_multilingual_v2.*ElevenLabs Metadata Source.*id3v2:TXXX.*value_json.*id3v2:PRIV.*data_json.*voice_id.*Rachel/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["elevenlabs.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 encoded hex/base64 text metadata",
        input: ENCODED_ELEVENLABS_MP3_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*base64_metadata.*value_decoded.*encoding.*base64.*text.*provider.*ElevenLabs.*json.*voice_id.*Rachel.*hex_metadata.*value_decoded.*encoding.*hex.*text.*provider.*ElevenLabs.*json.*voice_id.*Rachel/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["encoded-elevenlabs.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 chained encoded metadata",
        input: CHAINED_ENCODED_ELEVENLABS_MP3_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*base64_hex_json_metadata.*value_decoded.*encoding.*base64.*decoded.*encoding.*hex.*json.*provider.*ElevenLabs.*voice_id.*Rachel.*chain.*base64.*hex.*json/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["chained-elevenlabs.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 ElevenLabs standard text metadata",
        input: STANDARD_TEXT_ELEVENLABS_MP3_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*Title<\/td><td>ElevenLabs Standard Text<\/td>.*ElevenLabs Metadata Source.*id3v2:TIT2.*ElevenLabs Standard Text/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["elevenlabs-text.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 GEOB JSON metadata",
        input: GEOB_ELEVENLABS_MP3_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*ID3v2 Frames.*GEOB.*object_bytes.*object_json.*model_id.*eleven_multilingual_v2.*ID3v2 GEOB Objects.*metadata\.json.*ElevenLabs Metadata Source.*id3v2:GEOB.*voice_id.*Rachel/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["geob-elevenlabs.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 GEOB C2PA JUMBF metadata",
        input: C2PA_JUMBF_GEOB_MP3_HEX,
        expectedMatch: /^(?=[\s\S]*Provenance systems<\/td><td>c2pa<\/td>)(?=[\s\S]*Metadata sources<\/td><td>None<\/td>)(?=[\s\S]*C2PA Provenance)(?=[\s\S]*Carrier source<\/td><td>id3v2:GEOB<\/td>)(?=[\s\S]*Carrier content_type<\/td><td>application\/x-c2pa-manifest-store<\/td>)(?=[\s\S]*Carrier filename<\/td><td>c2pa<\/td>)(?=[\s\S]*Carrier description<\/td><td>c2pa manifest store<\/td>)(?=[\s\S]*Carrier byte_length<\/td><td>\d+<\/td>)(?=[\s\S]*Active manifest<\/td><td>urn:c2pa:test-manifest<\/td>)(?=[\s\S]*C2PA\/JUMBF Structure)(?=[\s\S]*JUMBF superbox)(?=[\s\S]*Assertions<\/td><td>2<\/td>)(?=[\s\S]*C2PA Assertion: c2pa\.actions\.v2)(?=[\s\S]*Source<\/td><td>jumb\[0\]\.jumb\[1\]\.jumb\[1\]\.jumb\[1\]\.cbor\[1\]<\/td>)(?=[\s\S]*softwareAgent<\/td><td>ElevenLabs<\/td>)(?=[\s\S]*digitalSourceType<\/td><td>trainedAlgorithmicMedia<\/td>)(?=[\s\S]*C2PA Assertion: stds\.schema-org\.CreativeWork)(?=[\s\S]*claim_generator<\/td><td>ElevenLabs Test Generator<\/td>)(?=[\s\S]*urn:c2pa:test-manifest)(?=[\s\S]*cbor)[\s\S]*$/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["c2pa-jumbf.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 C2PA output avoids decoded payload duplication",
        input: C2PA_JUMBF_GEOB_MP3_HEX,
        unexpectedMatch: /C2PA\/JUMBF Summary|ID3v2 GEOB Objects|GEOB \u2014 General encapsulated object|object_jumbf|decoded_payloads|object_hex_preview/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["c2pa-jumbf.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 structured ID3v2 metadata families",
        input: RICH_ID3_MP3_HEX,
        expectedMatch: /ID3v2 Attached Pictures.*image\/jpeg.*Cover \(front\).*image_length.*5.*ID3v2 URL Frames.*WOAR.*https:\/\/artist\.example\/profile.*ID3v2 Lyrics\/Text.*language.*eng.*Hello lyric line.*text_bytes.*16.*ID3v2 Popularimeters.*user@example\.com.*rating.*196.*counter.*5.*Embedded Objects.*id3v2:APIC.*image\/jpeg/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["rich-id3.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 APIC PNG metadata is unwrapped",
        input: APIC_PNG_METADATA_MP3_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*ID3v2 Attached Pictures.*PNG cover.*image_metadata.*PNG.*Comment.*value_decoded.*chain.*base64.*hex.*json.*Embedded Objects.*id3v2:APIC.*image\/png.*metadata.*PNG/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["apic-png.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 APIC JPEG EXIF GPS metadata",
        input: APIC_JPEG_EXIF_MP3_HEX,
        expectedMatch: /ID3v2 Attached Pictures.*EXIF cover.*image_metadata.*JPEG.*exif.*ifd0.*make.*TestCam.*model.*Model X.*software.*ForensicApp.*date_time_original.*2026:06:17 11:59:58.*gps.*coordinates.*51\.5, -0\.12.*altitude_meters.*35.*Embedded Objects.*id3v2:APIC.*image\/jpeg.*metadata.*JPEG/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["apic-exif.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 ID3v2 extended header",
        input: EXTENDED_HEADER_MP3_HEX,
        expectedMatch: /Title<\/td><td>Extended Header Song<\/td>.*ID3v2 Header.*extended_header.*size.*6.*ID3v2 Frames.*TIT2.*Extended Header Song/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["extended-header.mp3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP3 ID3v2.2 legacy metadata",
        input: ID3V22_MP3_HEX,
        expectedMatch: /Title<\/td><td>Legacy Song<\/td>.*ID3v2 Frames.*TT2.*Legacy Song.*PIC.*Attached picture.*ID3v2 Attached Pictures.*Legacy cover.*image\/jpeg.*ID3v2 URL Frames.*WAR.*https:\/\/legacy\.example\/artist.*Embedded Objects.*id3v2:PIC/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["legacy-id3v22.mp3", 524288] }
        ]
    },

    // ---- WAV ----
    {
        name: "Extract Audio Metadata: WAV container and MIME",
        input: WAV_HEX,
        expectedMatch: /Container<\/td><td>wav<\/td>.*MIME<\/td><td>audio\/wav<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.wav", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WAV RIFF chunks (fmt)",
        input: WAV_HEX,
        expectedMatch: /RIFF Chunks.*fmt .*16 bytes @ offset 20/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.wav", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WAV chained RIFF INFO metadata",
        input: CHAINED_RIFF_INFO_WAV_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*RIFF INFO Decoded.*ICMT.*encoding.*base64.*decoded.*encoding.*hex.*json.*provider.*ElevenLabs.*chain.*base64.*hex.*json/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["chained-info.wav", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: AVI RIFF headers",
        input: AVI_HEADERS_HEX,
        expectedMatch: /Container<\/td><td>avi<\/td>.*MIME<\/td><td>video\/x-msvideo<\/td>.*Metadata systems<\/td><td>riff_info, avi_headers<\/td>.*Duration<\/td><td>10\.000 s<\/td>.*AVI Main Header.*1920x1080.*300 frames.*10\.000 s.*2 stream\(s\).*AVI Stream Headers.*Video.*handler: avc1.*rate: 30\/1.*Audio.*handler: aac.*rate: 48000\/1024/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["headers.avi", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: BWF bext forensic fields",
        input: BWF_BEXT_FORENSIC_HEX,
        expectedMatch: /Metadata systems<\/td><td>riff_info, bwf_bext<\/td>.*BWF bext.*description<\/td><td>Field recorder take<\/td>.*originator<\/td><td>Unit42<\/td>.*originator_reference<\/td><td>ORIGREF123<\/td>.*time_reference_samples<\/td><td>48000<\/td>.*version<\/td><td>2<\/td>.*umid.*01020304.*loudness.*value_lufs.*-23.*range_lu.*8\.5.*coding_history<\/td><td>A=PCM,F=48000,W=24,M=stereo,T=Unit42;/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["forensic-bwf.wav", 524288] }
        ]
    },

    // ---- FLAC ----
    {
        name: "Extract Audio Metadata: FLAC container and common tags",
        input: FLAC_HEX,
        expectedMatch: /Container<\/td><td>flac<\/td>.*Title<\/td><td>Galway<\/td>.*Artist<\/td><td>Kevin MacLeod<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.flac", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: FLAC metadata blocks (STREAMINFO, VORBIS_COMMENT)",
        input: FLAC_HEX,
        expectedMatch: /FLAC Metadata Blocks.*STREAMINFO<\/td><td>34 bytes<\/td>.*VORBIS_COMMENT<\/td><td>86 bytes<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.flac", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: FLAC Vorbis comments (vendor, tags)",
        input: FLAC_HEX,
        expectedMatch: /Vorbis Comments.*Vendor<\/td><td>Lavf56\.40\.101<\/td>.*TITLE<\/td><td>Galway<\/td>.*ARTIST<\/td><td>Kevin MacLeod<\/td>.*ENCODER<\/td><td>Lavf56\.40\.101<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.flac", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: FLAC detections",
        input: FLAC_HEX,
        expectedMatch: /Metadata systems<\/td><td>flac_metablocks, vorbis_comments<\/td>/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.flac", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: FLAC PICTURE image metadata is unwrapped",
        input: FLAC_PICTURE_HEX,
        expectedMatch: /FLAC Metadata Blocks.*PICTURE<\/td><td>\d+ bytes<\/td>.*Embedded Objects.*flac:PICTURE.*image\/png.*metadata.*PNG.*Comment.*value_decoded.*chain.*base64.*hex.*json/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["picture.flac", 524288] }
        ]
    },

    // ---- AAC ----
    {
        name: "Extract Audio Metadata: AAC container and MIME",
        input: AAC_HEX,
        expectedMatch: /Container<\/td><td>aac<\/td>.*MIME<\/td><td>audio\/aac<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.aac", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: AAC ADTS technical fields",
        input: AAC_HEX,
        expectedMatch: /AAC ADTS.*mpeg_version<\/td><td>MPEG-4<\/td>.*profile<\/td><td>LC<\/td>.*sample_rate<\/td><td>44100<\/td>.*channel_description<\/td><td>stereo<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.aac", 524288] }
        ]
    },

    // ---- AC3 ----
    {
        name: "Extract Audio Metadata: AC3 container and MIME",
        input: AC3_HEX,
        expectedMatch: /Container<\/td><td>ac3<\/td>.*MIME<\/td><td>audio\/ac3<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.ac3", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: AC3 technical fields (sample rate, bitrate, channels)",
        input: AC3_HEX,
        expectedMatch: /AC3 \(Dolby Digital\).*sample_rate<\/td><td>44100<\/td>.*bitrate_kbps<\/td><td>192<\/td>.*channel_layout<\/td><td>2\.0 \(L R\)<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.ac3", 524288] }
        ]
    },

    // ---- OGG Vorbis ----
    {
        name: "Extract Audio Metadata: OGG container and common tags",
        input: OGG_HEX,
        expectedMatch: /Container<\/td><td>ogg<\/td>.*Title<\/td><td>Galway<\/td>.*Artist<\/td><td>Kevin MacLeod<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.ogg", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: OGG Vorbis comments (vendor, encoder)",
        input: OGG_HEX,
        expectedMatch: /Vorbis Comments.*Vendor<\/td><td>Lavf56\.40\.101<\/td>.*ENCODER<\/td><td>Lavc56\.60\.100 libvorbis<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.ogg", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: OGG ElevenLabs Vorbis provenance",
        input: ELEVENLABS_OGG_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*Vorbis Comments.*PROVIDER<\/td><td>ElevenLabs<\/td>.*MODEL<\/td><td>eleven_multilingual_v2<\/td>.*ElevenLabs Metadata Source.*ogg:VORBIS_COMMENT/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["elevenlabs.ogg", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: OGG chained Vorbis metadata",
        input: CHAINED_OGG_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*Vorbis Comments.*METADATA.*value_decoded.*encoding.*base64.*decoded.*encoding.*hex.*json.*voice_id.*Rachel.*chain.*base64.*hex.*json/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["chained.ogg", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: OGG Vorbis picture metadata is unwrapped",
        input: VORBIS_PICTURE_OGG_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*Vorbis Comments.*METADATA_BLOCK_PICTURE.*picture.*image_metadata.*PNG.*Comment.*value_decoded.*chain.*base64.*hex.*json.*Embedded Objects.*ogg:VORBIS_COMMENT.*image\/png.*metadata.*PNG/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["vorbis-picture.ogg", 524288] }
        ]
    },

    // ---- Opus ----
    {
        name: "Extract Audio Metadata: Opus container and common tags",
        input: OPUS_HEX,
        expectedMatch: /Container<\/td><td>opus<\/td>.*Title<\/td><td>Galway<\/td>.*Artist<\/td><td>Kevin MacLeod<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.opus", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: Opus Vorbis comments (vendor, encoder)",
        input: OPUS_HEX,
        expectedMatch: /Vorbis Comments.*Vendor<\/td><td>Lavf58\.19\.102<\/td>.*ENCODER<\/td><td>Lavc58\.34\.100 libopus<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.opus", 524288] }
        ]
    },

    // ---- WMA/ASF ----
    {
        name: "Extract Audio Metadata: WMA container and MIME",
        input: WMA_HEX,
        expectedMatch: /Container<\/td><td>wma<\/td>.*MIME<\/td><td>audio\/x-ms-wma<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.wma", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WMA common tags (title, artist)",
        input: WMA_HEX,
        expectedMatch: /Title<\/td><td>Galway<\/td>.*Artist<\/td><td>Kevin MacLeod<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.wma", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WMA ASF Content Description",
        input: WMA_HEX,
        expectedMatch: /ASF Content Description.*title<\/td><td>Galway<\/td>.*author<\/td><td>Kevin MacLeod<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.wma", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WMA chained ASF Content Description",
        input: CHAINED_ASF_WMA_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*ASF Content Description.*title_decoded.*encoding.*base64.*decoded.*encoding.*hex.*json.*provider.*ElevenLabs.*chain.*base64.*hex.*json/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["chained.wma", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WMA ASF Extended Content (encoding settings)",
        input: WMA_HEX,
        expectedMatch: /ASF Extended Content.*WM\/EncodingSettings<\/td><td>Lavf56\.40\.101<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.wma", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: ASF file and stream properties",
        input: ASF_TECHNICAL_WMA_HEX,
        expectedMatch: /Metadata systems<\/td><td>asf_header, asf_file_properties, asf_stream_properties<\/td>.*ASF File Properties.*file_size<\/td><td>123456<\/td>.*creation_date<\/td><td>1970-01-01T00:00:01\.000Z<\/td>.*maximum_bitrate<\/td><td>192000<\/td>.*duration_seconds<\/td><td>10<\/td>.*ASF Stream Properties.*stream_type.*Audio.*stream_number.*1/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["technical.wma", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WMA detections",
        input: WMA_HEX,
        expectedMatch: /Metadata systems<\/td><td>asf_header, asf_content_desc, asf_ext_content_desc<\/td>/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.wma", 524288] }
        ]
    },

    // ---- M4A ----
    {
        name: "Extract Audio Metadata: M4A container, MIME and brand",
        input: M4A_HEX,
        expectedMatch: /SHA-256<\/td><td>[0-9a-f]{64}<\/td>.*SHA-1<\/td><td>[0-9a-f]{40}<\/td>.*MD5<\/td><td>[0-9a-f]{32}<\/td>.*Container<\/td><td>m4a<\/td>.*MIME<\/td><td>audio\/mp4<\/td>.*Brand<\/td><td>M4A <\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A top-level atoms (ftyp, mdat)",
        input: M4A_HEX,
        expectedMatch: /MP4 Top-Level Atoms.*ftyp<\/td>.*mdat<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A nested ilst metadata",
        input: NESTED_M4A_HEX,
        expectedMatch: /Metadata systems<\/td><td>mp4_atoms, mp4_ilst<\/td>.*Title<\/td><td>Nested Song<\/td>.*Artist<\/td><td>Nested Artist<\/td>.*MP4 Metadata Items.*\xA9nam.*Nested Song/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["nested.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A chained ilst metadata",
        input: CHAINED_M4A_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*MP4 Metadata Items.*\xA9cmt.*value_decoded.*encoding.*base64.*decoded.*encoding.*hex.*json.*voice_id.*Rachel.*chain.*base64.*hex.*json/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["chained.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A cover art metadata",
        input: COVER_M4A_HEX,
        expectedMatch: /MP4 Metadata Items.*covr.*JPEG image.*Embedded Objects.*mp4:ilst:covr.*image\/jpeg.*6 bytes/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["cover.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A PNG cover art metadata is unwrapped",
        input: PNG_COVER_M4A_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*MP4 Metadata Items.*covr.*PNG image.*embedded.*PNG.*Comment.*value_decoded.*chain.*base64.*hex.*json.*Embedded Objects.*mp4:ilst:covr.*image\/png.*metadata.*PNG/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["png-cover.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A iTunSMPB gapless metadata",
        input: ITUNSMPB_M4A_HEX,
        expectedMatch: /MP4 Metadata Items.*iTunSMPB.*gapless.*encoder_delay_samples.*2112.*end_padding_samples.*320.*original_sample_count.*343680/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["gapless.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A forensic iTunes attribution hint",
        input: ITUNSMPB_M4A_HEX,
        expectedMatch: /Forensic systems<\/td><td>mp4_forensic<\/td>.*Forensic Attribution Signals.*iTunSMPB.*Apple\/iTunes-style gapless playback metadata.*appl \(Apple\).*Handler vendor IDs.*Forensic Attribution Limitations.*No embedded.*artist\/author.*C2PA\/JUMBF/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["gapless.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: host provenance sidecar parses Gmail and quarantine",
        input: M4A_HEX,
        expectedMatch: /^(?=[\s\S]*Forensic systems<\/td><td>mp4_forensic, host_provenance_sidecar<\/td>)(?=[\s\S]*Host Provenance Sidecar)(?=[\s\S]*permmsgid.*msg-f:1866969421726938517)(?=[\s\S]*thread_id.*19e8cecc248cf595)(?=[\s\S]*account_key.*9322f8b905)(?=[\s\S]*saddbat.*SECRET)(?=[\s\S]*query_pairs)(?=[\s\S]*Safari)(?=[\s\S]*2026-06-03T10:12:27\.000Z)(?=[\s\S]*last_used_date)(?=[\s\S]*hard_link_count.*2)(?=[\s\S]*Spotlight server is disabled)(?=[\s\S]*Attribution Next Steps.*Gmail UI correlation)[\s\S]*$/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["sidecar.m4a", 524288, HOST_PROVENANCE_SIDECAR] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A mdta keys unwrap ilst items",
        input: MDTA_M4A_HEX,
        expectedMatch: /Metadata systems<\/td><td>mp4_atoms, mp4_ilst, mp4_keys<\/td>.*Metadata sources<\/td><td>elevenlabs<\/td>.*MP4 Metadata Items.*com\.elevenlabs\.metadata.*key: 1\/mdta.*voice_id.*Rachel.*MP4 Metadata Keys.*1<\/td><td>mdta:com\.elevenlabs\.metadata/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["mdta.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP4 standalone XMP payload metadata",
        input: XMP_MP4_HEX,
        expectedMatch: /Metadata systems<\/td><td>mp4_atoms, mp4_payloads<\/td>.*Metadata sources<\/td><td>elevenlabs<\/td>.*MP4 Metadata Payloads.*XMP_.*ElevenLabs XMP.*ElevenLabs Metadata Source.*mp4:XMP_/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["xmp.mp4", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MOV QuickTime udta location metadata",
        input: QUICKTIME_UDTA_LOCATION_MOV_HEX,
        expectedMatch: /^(?=[\s\S]*Container<\/td><td>mov<\/td>)(?=[\s\S]*MIME<\/td><td>video\/quicktime<\/td>)(?=[\s\S]*Metadata systems<\/td><td>mp4_atoms, mp4_udta<\/td>)(?=[\s\S]*Location<\/td><td>51\.5, -0\.12<\/td>)(?=[\s\S]*Software<\/td><td>iPhone 16 Pro<\/td>)(?=[\s\S]*Forensic Attribution Signals.*mp4:udta:\xA9xyz.*Location metadata)(?=[\s\S]*QuickTime User Data Items.*\xA9xyz.*source: udta.*location.*ISO6709.*latitude.*51\.5.*longitude.*-0\.12.*\xA9too.*iPhone 16 Pro)[\s\S]*$/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["location.mov", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A UTF-16 ilst text metadata",
        input: UTF16_M4A_HEX,
        expectedMatch: /Title<\/td><td>UTF16 Song<\/td>.*MP4 Metadata Items.*UTF-16 text.*UTF16 Song/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["utf16.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A rich ilst metadata",
        input: RICH_M4A_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*Track<\/td><td>2\/9<\/td>.*MP4 Metadata Items.*trkn.*2\/9.*tmpo.*Signed integer.*120.*covr.*PNG image.*ELEVENLABS_METADATA.*com\.apple\.iTunes.*Embedded Objects.*mp4:ilst:covr.*image\/png.*8 bytes.*ElevenLabs Metadata Source.*mp4:ilst:ELEVENLABS_METADATA/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["rich.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: M4A technical summary",
        input: TECHNICAL_M4A_HEX,
        expectedMatch: /^(?=[\s\S]*Metadata systems<\/td><td>mp4_atoms, mp4_technical<\/td>)(?=[\s\S]*Duration<\/td><td>7\.211 s<\/td>)(?=[\s\S]*Language<\/td><td>eng<\/td>)(?=[\s\S]*MP4 Technical Summary)(?=[\s\S]*File type<\/td><td>major brand: M4A .*compatible: M4A , mp42, isom<\/td>)(?=[\s\S]*Movie<\/td><td>7\.211 s.*timescale: 48000)(?=[\s\S]*Track 1<\/td><td>.*SoundHandler.*codec: AAC LC.*format: mp4a.*sample rate: 48000 Hz.*channels: mono.*sample-entry channels: 2.*sample size: 16 bit.*samples: 338.*chunks: 1.*balance: 0.*language: eng.*7\.211 s)(?=[\s\S]*MP4 Forensic Analysis)(?=[\s\S]*Media accounting<\/td><td>.*fully_accounted_for.*true)(?=[\s\S]*free atom<\/td><td>16 payload bytes.*zero-filled)(?=[\s\S]*aac_channel_count_mismatch<\/td><td>status: info)[\s\S]*$/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["technical.m4a", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: MP4 video technical summary",
        input: TECHNICAL_MP4_VIDEO_HEX,
        expectedMatch: /Container<\/td><td>mp4<\/td>.*MIME<\/td><td>video\/mp4<\/td>.*Metadata systems<\/td><td>mp4_atoms, mp4_technical<\/td>.*MP4 Technical Summary.*Track 1<\/td><td>.*VideoHandler.*format: avc1.*dimensions: 1920x1080.*compressor: avc1.*depth: 24.*language: eng.*2\.000 s/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["technical.mp4", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: WebM/Matroska metadata unwrappers",
        input: WEBM_METADATA_HEX,
        expectedMatch: /^(?=[\s\S]*Container<\/td><td>webm<\/td>)(?=[\s\S]*MIME<\/td><td>video\/webm<\/td>)(?=[\s\S]*Metadata systems<\/td><td>ebml, matroska_info, matroska_tracks, matroska_tags, matroska_attachments<\/td>)(?=[\s\S]*Metadata sources<\/td><td>elevenlabs<\/td>)(?=[\s\S]*Duration<\/td><td>12\.500 s<\/td>)(?=[\s\S]*Language<\/td><td>eng<\/td>)(?=[\s\S]*Matroska\/WebM Info.*WebM Title.*12\.500 s)(?=[\s\S]*Matroska\/WebM Tracks.*V_VP9.*640x360.*A_OPUS.*48000 Hz.*2 channel)(?=[\s\S]*Matroska\/WebM Tags.*COMMENT.*voice_id.*Rachel)(?=[\s\S]*Matroska\/WebM Attachments.*cover\.png.*image\/png.*object_image.*PNG)(?=[\s\S]*Embedded Objects.*matroska:Attachment.*image\/png.*metadata.*PNG)[\s\S]*$/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["metadata.webm", 524288] }
        ]
    },

    // ---- AIFF ----
    {
        name: "Extract Audio Metadata: AIFF container, MIME and brand",
        input: AIFF_HEX,
        expectedMatch: /Container<\/td><td>aiff<\/td>.*MIME<\/td><td>audio\/aiff<\/td>.*Brand<\/td><td>AIFF<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.aiff", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: AIFF common tag (title from NAME chunk)",
        input: AIFF_HEX,
        expectedMatch: /Title<\/td><td>Galway<\/td>/,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.aiff", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: AIFF chunks (NAME)",
        input: AIFF_HEX,
        expectedMatch: /AIFF Chunks.*NAME<\/td><td>Galway<\/td>/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["test.aiff", 524288] }
        ]
    },
    {
        name: "Extract Audio Metadata: AIFF chained text chunk metadata",
        input: CHAINED_AIFF_HEX,
        expectedMatch: /Metadata sources<\/td><td>elevenlabs<\/td>.*AIFF Chunks.*NAME.*value_decoded.*encoding.*base64.*decoded.*encoding.*hex.*json.*provider.*ElevenLabs.*chain.*base64.*hex.*json/s,
        recipeConfig: [
            { op: "From Hex", args: ["None"] },
            { op: "Extract Audio Metadata", args: ["chained.aiff", 524288] }
        ]
    },
]);
