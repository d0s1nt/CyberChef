# cyberchefaudio: suggested improvements

Reviewed 25 December 2026. Scope: the Extract Audio Metadata operation, its three `Audio*` library files and their tests. The rest of CyberChef is upstream code and was not reviewed.

The operation already covers a lot of formats and its HTML output is escaped consistently. The main problem is that it can report "nothing found" when metadata is present, which matters most in a forensic tool.

## Ranked list

| # | Improvement | Impact | Effort | Patch |
|---|---|---|---|---|
| 1 | Detect C2PA in MP4/M4A/MOV and WAV, and pick the right active manifest | High | M | `01-c2pa-carriers.patch` |
| 2 | Stop tiny malformed files hanging the tab | High | S | `02-malformed-hangs.patch` |
| 3 | Fix ID3v2 decoding, and read ID3 in WAV, AIFF, FLAC and AAC | High | M | `03-id3v2.patch` |
| 4 | Support RF64/BW64 properly; report WAV format and duration | High | M | `04-riff.patch` |
| 5 | Fix APEv2, which currently misreads every normal tag | Med | S | `05-apev2.patch` |
| 6 | Reassemble Ogg pages; report Opus/Vorbis stream details | Med | M | `06-ogg-pages.patch` |
| 7 | Report MP3 bitrate, duration and encoder | Med | M | `07-mpeg-stream.patch` |
| 8 | Keep pasted host evidence out of the page URL | Med | M | None: needs your decision |

`08-tests.patch` registers the new test file.

## How to apply

Apply in number order. Later patches build on earlier ones, so you can stop after any number but not skip one.

```sh
cd /Users/dad/Projects/cyberchefaudio/CyberChef
for p in ../Improvements/patches/*.patch; do patch -p1 < "$p" || break; done
cp ../Improvements/CyberChef/tests/operations/tests/ExtractAudioMetadataContainers.mjs tests/operations/tests/
```

`git apply ../Improvements/patches/01-c2pa-carriers.patch` (and so on) also works. If you stop early, leave out `08-tests.patch` and the `cp`, because the new tests expect all seven fixes.

Then run the project's own checks, which need Node 24 and `npm ci`:

```sh
npm run lint
npm test
```

For a quick check without `node_modules` (Node 22.15 or later), run this from `CyberChef`. Only run it after patch 02: the first malformed-file test never finishes on the old code.

```sh
node ../Improvements/verify/run-audio-tests.mjs . tests/operations/tests/ExtractAudioMetadata.mjs tests/operations/tests/ExtractAudioMetadataContainers.mjs
```

## Details

All library changes are in `src/core/lib/AudioParsers.mjs` unless noted. Patches 01, 03, 04, 06 and 07 also make small changes to `src/core/operations/ExtractAudioMetadata.mjs`.

### 1. C2PA detection

- MP4-family files carry C2PA in a `uuid` box, where a short header comes before the manifest data. The parser did not skip that header, so it found nothing and then stated "No embedded ... C2PA/JUMBF attribution marker(s) found".
- WAV files carry it in a `C2PA` chunk, which was ignored.
- The active manifest is the last one in the store. The code reported the first, which can be an older ingredient.
- The claim generator, instance ID and signature algorithm are now filled in. The output also says that the signature is **not** validated.

### 2. Hangs on malformed files

- MP4 parsers looped to the size an atom *declares*, not the bytes that exist. A 16-byte file declaring 1 GB took 0.37 s, and time grows with the declared size. MP4 allows 64-bit sizes, so a tiny file could hang the tab indefinitely.
- An ID3 `POPM` play counter was decoded in quadratic time: 128 KB took 0.66 s, and doubling the size roughly quadruples that.
- Both now take about 1 ms or less.

### 3. ID3v2

Also changes `AudioBytes.mjs` and `AudioMetaSchema.mjs`.

- Big-endian UTF-16 text came out as garbage.
- Unsynchronised tags, v2.4 data length indicators and plain-integer v2.4 frame sizes were not handled, which corrupted text or dropped later frames.
- Compressed or encrypted frames were shown as if they were text. They are now labelled.
- Multiple values were run together (`OneTwo`). They are now `One / Two`.
- A tag footer caused the last 10 bytes of frames to be cut off.
- ID3 chunks in WAV and AIFF were ignored. FLAC and AAC files starting with an ID3 tag were identified as MP3, losing their own metadata.
- AIFF now reports author, copyright, comment, format and duration.

### 4. RIFF, RF64 and BW64

Also changes `AudioMetaSchema.mjs`.

- RF64 files were "unknown". In BW64 files, a data chunk using the 64-bit size stopped parsing, so any later `axml` or `bext` chunk was lost.
- A chunk cut off by the end of the file vanished from the report. It is now listed as truncated.
- WAV codec, channels, sample rate, bit depth and duration are reported. Album, track and software `INFO` fields are mapped to common tags.

### 5. APEv2

- With the usual header, the parser mistook the header for the footer. Without one, it skipped the first 32 bytes of items. Either way the items were wrong.
- Title, artist and similar fields now reach the common tags. Cover art is listed as an embedded object, not printed as garbled text.

### 6. Ogg

- Comments were read straight through page headers, so anything longer than about 64 KB (typically cover art) was corrupted, along with every tag after it.
- Codec, channels, sample rate and duration are now reported, and Ogg FLAC comments are read. The old scan remains as a fallback for damaged files.

### 7. MP3 stream details

- MP3 was the only major format with no technical details. Version, layer, bitrate, sample rate, channel mode and encoder (for example `LAME3.100`) are now shown. The encoder is a useful attribution hint.
- Duration appears only when the encoder's frame count is present. It is not guessed from the bitrate.

### 8. Host evidence in the page URL (no code written)

- CyberChef writes recipe arguments into the page URL. The "Host provenance sidecar" is an argument, so pasted Gmail attachment URLs, including the account key and message identifiers, go into browser history (when "update URL" is on), saved recipes, shared links and the bug-report link.
- An existing test expects those values unredacted, so this looks like a deliberate choice about the *output*. The URL exposure may not be.
- Suggested fix: move the sidecar into its own operation that takes the text as **input**, since input can be left out of saved links. The alternative is a "Redact tokens" option, on by default.

## What was tested

- The 65 existing tests pass on the original code and after each of patches 01 to 07. All 25 new tests pass once patches 01 to 07 are applied.
- Before the fixes, 23 of the 25 new tests failed. The other two cover the hangs, which were timed separately.
- About 4.1 million randomly damaged inputs caused no exceptions in the patched parsers. The slowest took 4 ms.
- The patches apply cleanly in order to the current source.

`.work/` (2.6 MB) holds the temporary files used to build and check the patches. Nothing needs it, so delete it: `rm -r /Users/dad/Projects/cyberchefaudio/Improvements/.work`

**Not tested:**

- `npm test`, `npm run lint` and the browser build, because `node_modules` is not installed. The tests above ran the real operation and parsers through `verify/run-audio-tests.mjs`, which stubs the CyberChef framework modules.
- Real C2PA files. The C2PA fixtures are synthetic and written from my knowledge of the specification, so try a real signed M4A or MP4 and a WAV before relying on patch 01.
