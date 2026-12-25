/**
 * Extract Audio Metadata operation tests: container-level carriers and tag edge cases.
 *
 * All inputs are synthesised here, so every byte under test is visible.
 *
 * @author d0s1nt
 * @copyright Crown Copyright 2025
 * @license Apache-2.0
 */
import TestRegister from "../../lib/TestRegister.mjs";

const ascii = (s) => Array.from(s, (ch) => ch.charCodeAt(0));
const toHex = (bytes) => bytes.map((x) => x.toString(16).padStart(2, "0")).join("");
const zeros = (n) => Array(n).fill(0);
const be16 = (n) => [(n >>> 8) & 0xff, n & 0xff];
const be32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le16 = (n) => be16(n).reverse();
const le32 = (n) => be32(n).reverse();
const le64 = (n) => [...le32(n), ...le32(0)];

// ---- C2PA / JUMBF ----
const box = (type, payload) => [...be32(payload.length + 8), ...ascii(type), ...payload];
const superbox = (label, children, code = "c2pa") => box("jumb", [
    ...box("jumd", [...ascii(code), ...zeros(12), 0x03, ...ascii(label), 0x00]),
    ...children.flat(),
]);
const cborText = (s) => s.length < 24 ? [0x60 + s.length, ...ascii(s)] : [0x78, s.length, ...ascii(s)];
const manifest = (urn, generator) => superbox(urn, [
    superbox("c2pa.claim", [box("cbor", [
        0xa2,
        ...cborText("claim_generator"), ...cborText(generator),
        ...cborText("instanceID"), ...cborText(`xmp:iid:${generator}`),
    ])], "c2cl"),
    // COSE_Sign1: tag 18, [protected {1: -7}, unprotected {}, null payload, 4-byte signature]
    superbox("c2pa.signature", [box("cbor", [0xd2, 0x84, 0x43, 0xa1, 0x01, 0x26, 0xa0, 0xf6, 0x44, 0x80, 0x81, 0x82, 0x83])], "c2cs"),
], "c2ma");
const C2PA_STORE = superbox("c2pa", [
    manifest("urn:c2pa:older-ingredient", "OldGen"),
    manifest("urn:c2pa:newest-active", "NewGen"),
]);
const C2PA_UUID = [0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c, 0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81];
const C2PA_MP4 = [
    ...box("ftyp", [...ascii("M4A "), ...be32(0), ...ascii("M4A ")]),
    ...box("uuid", [...C2PA_UUID, ...be32(0), ...ascii("manifest"), 0x00, ...zeros(8), ...C2PA_STORE]),
    ...box("mdat", zeros(16)),
];

// ---- RIFF ----
const chunk = (id, payload, size = payload.length) => [...ascii(id), ...le32(size), ...payload, ...(payload.length % 2 ? [0] : [])];
const riff = (magic, chunks, size) => {
    const body = [...ascii("WAVE"), ...chunks.flat()];
    return [...ascii(magic), ...le32(size ?? body.length), ...body];
};
// 16-bit stereo 48 kHz PCM: 192000 bytes per second
const FMT = chunk("fmt ", [...le16(1), ...le16(2), ...le32(48000), ...le32(192000), ...le16(4), ...le16(16)]);
const RF64_WAV = riff("RF64", [
    chunk("ds64", [...le64(20000), ...le64(19200), ...le64(4800), ...le32(0)]),
    FMT,
    chunk("data", zeros(19200), 0xffffffff),
    chunk("axml", ascii("<adm>after data</adm>")),
], 0xffffffff);

// ---- ID3v2 ----
const synchsafe = (n) => [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
const frame = (id, data, formatFlags = 0, size = be32(data.length)) => [...ascii(id), ...size, 0x00, formatFlags, ...data];
const tag = (version, frames, flags = 0) => {
    const body = frames.flat();
    return [...ascii("ID3"), version, 0x00, flags, ...synchsafe(body.length), ...body];
};
const TITLE_TAG = tag(3, [frame("TIT2", [0x03, ...ascii("Tag In Chunk")])]);

// ---- AIFF ----
const aiffChunk = (id, payload) => [...ascii(id), ...be32(payload.length), ...payload, ...(payload.length % 2 ? [0] : [])];
const AIFF_BODY = [
    ...ascii("AIFF"),
    // 2 channels, 88200 frames, 16 bit, 44100 Hz as an 80-bit extended float
    ...aiffChunk("COMM", [...be16(2), ...be32(88200), ...be16(16), 0x40, 0x0e, 0xac, 0x44, ...zeros(6)]),
    ...aiffChunk("AUTH", ascii("Aiff Author")),
    ...aiffChunk("ID3 ", TITLE_TAG),
];

// ---- APEv2 ----
const apeItem = (key, value, flags = 0) => [...le32(value.length), ...le32(flags), ...ascii(key), 0x00, ...value];
const apeBlock = (size, count, flags) => [...ascii("APETAGEX"), ...le32(2000), ...le32(size), ...le32(count), ...le32(flags), ...zeros(8)];
const APE_ITEMS = [
    ...apeItem("Title", ascii("Ape Title")),
    ...apeItem("Artist", ascii("Ape Artist")),
    ...apeItem("Cover Art (Front)", [...ascii("cover.jpg"), 0x00, 0xff, 0xd8, 0xff, 0xd9], 2),
];
const apeTag = (withHeader) => [
    ...(withHeader ? apeBlock(APE_ITEMS.length + 32, 3, 0xa0000000) : []),
    ...APE_ITEMS,
    ...apeBlock(APE_ITEMS.length + 32, 3, withHeader ? 0x80000000 : 0),
];

// ---- MPEG audio: MPEG-1 Layer III, 128 kb/s, 44.1 kHz, joint stereo, 417-byte frames ----
const mpegFrame = (payload = []) => [0xff, 0xfb, 0x90, 0x64, ...payload, ...zeros(413 - payload.length)];
const XING = [...zeros(32), ...ascii("Info"), ...be32(3), ...be32(100), ...be32(41700), ...ascii("LAME3.100")];
const MPEG_AUDIO = [...mpegFrame(XING), ...mpegFrame(), ...mpegFrame()];

// ---- Ogg ----
const oggPage = (flags, granule, sequence, lacing, data) => [
    ...ascii("OggS"), 0x00, flags, ...le64(granule), ...le32(7), ...le32(sequence), ...zeros(4),
    lacing.length, ...lacing, ...data,
];
const OPUS_HEAD = [...ascii("OpusHead"), 0x01, 0x02, ...le16(312), ...le32(44100), ...le16(0), 0x00];
const LONG_COMMENT = `LONG=${"x".repeat(66000)}END`;
const OPUS_TAGS = [
    ...ascii("OpusTags"), ...le32(4), ...ascii("test"), ...le32(2),
    ...le32(LONG_COMMENT.length), ...ascii(LONG_COMMENT),
    ...le32(16), ...ascii("TITLE=After Page"),
];
const OPUS_REST = OPUS_TAGS.slice(255 * 255);
const MULTI_PAGE_OPUS = [
    ...oggPage(2, 0, 0, [OPUS_HEAD.length], OPUS_HEAD),
    ...oggPage(0, 0, 1, Array(255).fill(255), OPUS_TAGS.slice(0, 255 * 255)),
    ...oggPage(1, 0, 2, [...Array(Math.floor(OPUS_REST.length / 255)).fill(255), OPUS_REST.length % 255], OPUS_REST),
    ...oggPage(4, 96312, 3, [1], [0xfc]),
];

// ---- Nested CBOR: each level is an array holding a byte string that is itself CBOR ----
const nestedCbor = (levels) => {
    let data = [0x81, 0x01];
    for (let i = 0; i < levels; i++) data = [0x81, 0x58, data.length, ...data];
    return data;
};
const FTYP = box("ftyp", [...ascii("M4A "), ...be32(0), ...ascii("M4A ")]);
const ILST_TITLE = box("moov", box("udta", box("meta", [...zeros(4), ...box("ilst",
    box("\xa9nam", box("data", [...be32(1), ...be32(0), ...ascii("After Payload")])))])));

/** Builds a test case for the operation. */
const test = (name, bytes, match) => ({
    name: `Extract Audio Metadata: ${name}`,
    input: toHex(bytes),
    ...match,
    recipeConfig: [
        { op: "From Hex", args: ["None"] },
        { op: "Extract Audio Metadata", args: ["test.bin", 524288] }
    ]
});

TestRegister.addTests([
    // ---- 01 C2PA carriers ----
    test("MP4 C2PA uuid box is detected", C2PA_MP4, {
        expectedMatch: /Provenance systems<\/td><td>c2pa<\/td>.*Carrier source<\/td><td>mp4:uuid<\/td>/s
    }),
    test("MP4 C2PA is not reported absent", C2PA_MP4, {
        unexpectedMatch: /No embedded[^<]*C2PA\/JUMBF/
    }),
    test("WAV C2PA chunk is detected", riff("RIFF", [FMT, chunk("C2PA", C2PA_STORE)]), {
        expectedMatch: /Provenance systems<\/td><td>c2pa<\/td>.*Carrier source<\/td><td>riff:C2PA<\/td>/s
    }),
    test("C2PA active manifest is the last in the store", C2PA_MP4, {
        expectedMatch: /Active manifest<\/td><td>urn:c2pa:newest-active<\/td>.*Claim generator<\/td><td>NewGen<\/td>.*Signature algorithm<\/td><td>ES256<\/td>.*Signature validation<\/td><td>Not performed/s
    }),

    // ---- 02 Malformed files. Before the fix, the first of these never finishes. ----
    test("MP4 atom declaring 4 PB in a 24-byte file", [...be32(1), ...ascii("ftyp"), ...be32(0x00100000), ...be32(0), ...ascii("isom"), ...be32(0)], {
        expectedMatch: /ftyp<\/td><td>4503599627370496 bytes @ offset 0 \(truncated; 24 bytes available\)/
    }),
    test("ID3v2 POPM counter of unreasonable length", tag(3, [frame("POPM", [...ascii("a@b"), 0x00, 0x01, ...Array(40).fill(0xff)])]), {
        expectedMatch: /ID3v2 Popularimeters.*Counter is longer than 16 bytes/s
    }),

    // ---- 03 ID3v2 ----
    test("ID3v2 UTF-16 big-endian BOM", tag(3, [frame("TIT2", [0x01, 0xfe, 0xff, 0x00, 0x48, 0x00, 0x69])]), {
        expectedMatch: /Title<\/td><td>Hi<\/td>/
    }),
    test("ID3v2.3 tag-level unsynchronisation", tag(3, [
        // Stored as FF 00 E0, really FF E0; the frame size counts the real bytes
        frame("TIT2", [0x00, 0xff, 0x00, 0xe0], 0, be32(3)),
        frame("TPE1", [0x03, ...ascii("After Unsync")]),
    ], 0x80), {
        expectedMatch: /Title<\/td><td>\xff\xe0<\/td>.*Artist<\/td><td>After Unsync<\/td>/s
    }),
    test("ID3v2.4 data length indicator", tag(4, [frame("TIT2", [...synchsafe(3), 0x03, ...ascii("Hi")], 0x01)]), {
        expectedMatch: /Title<\/td><td>Hi<\/td>/
    }),
    test("ID3v2.4 compressed frame is not shown as text", tag(4, [frame("TIT2", [...synchsafe(3), 0x78, 0x9c, 0x01], 0x09)]), {
        expectedMatch: /No common tags found.*TIT2.*Frame is compressed/s
    }),
    test("ID3v2.4 frame with a non-synchsafe size", tag(4, [
        frame("TIT2", [0x03, ...ascii("y".repeat(199))]),
        frame("TPE1", [0x03, ...ascii("After Long")]),
    ]), {
        expectedMatch: /Title<\/td><td><span[^>]*>y{199}<\/span><\/td>.*Artist<\/td><td>After Long<\/td>/s
    }),
    test("ID3v2.4 multiple values stay separate", tag(4, [frame("TPE1", [0x03, ...ascii("One"), 0x00, ...ascii("Two")])]), {
        expectedMatch: /Artist<\/td><td>One \/ Two<\/td>/
    }),
    test("ID3v2 inside a WAV id3 chunk", riff("RIFF", [FMT, chunk("id3 ", TITLE_TAG)]), {
        expectedMatch: /Metadata systems<\/td><td>riff_info, id3v2<\/td>.*Title<\/td><td>Tag In Chunk<\/td>/s
    }),
    test("AIFF ID3 chunk, author and COMM fields", [...ascii("FORM"), ...be32(AIFF_BODY.length), ...AIFF_BODY], {
        expectedMatch: /Title<\/td><td>Tag In Chunk<\/td>.*Artist<\/td><td>Aiff Author<\/td>.*Duration<\/td><td>2\.000 s<\/td>.*AIFF Format.*sample_rate<\/td><td>44100<\/td>/s
    }),
    test("FLAC behind an ID3v2 tag", [...TITLE_TAG, ...ascii("fLaC"), 0x81, ...zeros(3)], {
        expectedMatch: /Container<\/td><td>flac<\/td>.*Title<\/td><td>Tag In Chunk<\/td>.*PADDING<\/td><td>0 bytes<\/td>/s
    }),
    test("AAC behind an ID3v2 tag", [...TITLE_TAG, 0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc], {
        expectedMatch: /Container<\/td><td>aac<\/td>.*Title<\/td><td>Tag In Chunk<\/td>.*sample_rate<\/td><td>44100<\/td>/s
    }),

    // ---- 04 RIFF ----
    test("RF64 chunks after a 64-bit data chunk", RF64_WAV, {
        expectedMatch: /Container<\/td><td>rf64<\/td>.*Duration<\/td><td>0\.100 s<\/td>.*data<\/td><td>19200 bytes.*axml<\/td><td>21 bytes/s
    }),
    test("WAV format and duration", riff("RIFF", [FMT, chunk("data", zeros(19200))]), {
        expectedMatch: /Duration<\/td><td>0\.100 s<\/td>.*WAV Format.*codec<\/td><td>PCM<\/td>.*channels<\/td><td>2<\/td>.*sample_rate<\/td><td>48000<\/td>/s
    }),
    test("WAV truncated data chunk is reported", riff("RIFF", [FMT, chunk("data", zeros(100), 5000)]), {
        expectedMatch: /data<\/td><td>5000 bytes @ offset 44 \(truncated; 100 bytes available\)<\/td>/
    }),

    // ---- 05 APEv2 ----
    test("APEv2 tag with a header", [...MPEG_AUDIO, ...apeTag(true)], {
        expectedMatch: /Title<\/td><td>Ape Title<\/td>.*Artist<\/td><td>Ape Artist<\/td>.*APEv2 Tags.*Title<\/td><td>Ape Title<\/td>/s
    }),
    test("APEv2 tag without a header, before ID3v1", [...MPEG_AUDIO, ...apeTag(false), ...ascii("TAG"), ...zeros(125)], {
        expectedMatch: /APEv2 Tags.*Title<\/td><td>Ape Title<\/td>.*Artist<\/td><td>Ape Artist<\/td>/s
    }),
    test("APEv2 cover art is an embedded object", [...MPEG_AUDIO, ...apeTag(true)], {
        expectedMatch: /Embedded Objects.*apev2:Cover Art \(Front\) \| image\/jpeg \| 4 bytes/s
    }),

    // ---- 06 Ogg ----
    test("Opus comments spanning several Ogg pages", MULTI_PAGE_OPUS, {
        expectedMatch: /Title<\/td><td>After Page<\/td>.*LONG<\/td><td><span[^>]*>x{66000}END<\/span>/s
    }),
    test("Opus stream details and duration", MULTI_PAGE_OPUS, {
        expectedMatch: /Duration<\/td><td>2\.000 s<\/td>.*Ogg Stream.*codec<\/td><td>Opus<\/td>.*channels<\/td><td>2<\/td>.*input_sample_rate<\/td><td>44100<\/td>/s
    }),

    // ---- 07 MPEG audio ----
    test("MP3 stream details and encoder", [...TITLE_TAG, ...MPEG_AUDIO], {
        expectedMatch: /Duration<\/td><td>2\.612 s<\/td>.*MPEG Audio Stream.*version<\/td><td>MPEG-1<\/td>.*layer<\/td><td>III<\/td>.*bitrate_kbps<\/td><td>128<\/td>.*sample_rate<\/td><td>44100<\/td>.*channel_mode<\/td><td>Joint stereo<\/td>.*encoder<\/td><td>LAME3\.100<\/td>/s
    }),

    // ---- Gaps found while checking the fixes above ----
    test("nested CBOR does not hide later metadata", [
        ...FTYP, ...box("uuid", [...Array(16).fill(1), ...box("cbor", nestedCbor(60))]), ...ILST_TITLE,
    ], {
        expectedMatch: /Title<\/td><td>After Payload<\/td>.*Nested decoding limit reached/s
    }),
    test("MP4 child atom overrunning its parent stops at the parent", [
        ...FTYP, ...box("udta", [...be32(0x7fffffff), ...ascii("abcd"), ...ascii("inside")]), ...box("free", ascii("outsidetext")),
    ], {
        unexpectedMatch: /inside[^<]*outsidetext/
    }),
    test("C2PA uuid box without the purpose header", [...FTYP, ...box("uuid", [...C2PA_UUID, ...C2PA_STORE])], {
        expectedMatch: /Provenance systems<\/td><td>c2pa<\/td>.*Active manifest<\/td><td>urn:c2pa:newest-active<\/td>/s
    }),
    test("invalid second ID3 chunk does not discard the first", riff("RIFF", [FMT, chunk("id3 ", TITLE_TAG), chunk("ID3 ", zeros(12))]), {
        expectedMatch: /Metadata systems<\/td><td>riff_info, id3v2<\/td>.*Title<\/td><td>Tag In Chunk<\/td>.*TIT2/s
    }),
    test("ID3v2.4 TXXX multiple values stay separate", tag(4, [frame("TXXX", [0x03, ...ascii("Key"), 0x00, ...ascii("One"), 0x00, ...ascii("Two")])]), {
        expectedMatch: /One \/ Two/
    }),
    test("ID3v2.4 encrypted frame is not shown as text", tag(4, [frame("TIT2", [0x01, 0x03, ...ascii("Cipher")], 0x04)]), {
        expectedMatch: /No common tags found.*TIT2.*Frame is encrypted/s
    }),
    test("ID3v2.4 frame-level unsynchronisation", tag(4, [frame("TIT2", [0x00, 0xff, 0x00, 0xe0], 0x02)]), {
        expectedMatch: /Title<\/td><td>\xff\xe0<\/td>/
    }),
    test("deeply nested JSON text does not lose the report", tag(3, [
        frame("TIT2", [0x03, ...ascii("[".repeat(5000) + "]".repeat(5000))]),
        frame("TPE1", [0x03, ...ascii("After Json")]),
    ]), {
        expectedMatch: /Artist<\/td><td>After Json<\/td>/
    }),
]);
