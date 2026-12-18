# Mozilla Bergamot Translator & Firefox Translations models

HBS distributes the official WebAssembly runtime of Project Bergamot
(`bergamot-translator` `v0.6.0`, Remote Settings schema `3.0`) together with the
bidirectional `base`-tier Simplified Chinese <-> English neural machine
translation models (`en_zh-Hans` `2.2` and `zh-Hans_en` `2.0`) from Mozilla
Firefox Translations under `resources/bergamot/`.

Both the Bergamot WebAssembly runtime / Emscripten JavaScript loader and the
Firefox Translations `base` models are released by Mozilla under the Mozilla
Public License 2.0 (`MPL-2.0`, retained in `LICENSE`). Corresponding upstream
sources and training/inference pipelines are published at:

- Inference & model pipeline: <https://github.com/mozilla/translations>
  (WASM revision `1de4a085d3a7afb625c51a60aabb5ad298e4059f`, JS loader revision
  `eea6e5a80aa4ddd86d9cc35ce9a65b79aa3ab96d`)
- Firefox integration copy: <https://github.com/mozilla-firefox/firefox>
  (`toolkit/components/translations/bergamot-translator/bergamot-translator.js`)
- Official artifact registry:
  <https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-wasm/records>
  and
  <https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records>

`manifest.json` pins the exact revisions, CDN locations, file byte lengths and
SHA-256 digests for the runtime, the bundled `en_zh-Hans` / `zh-Hans_en` models,
and optional user-installed extension language packs. `scripts/build/prepare-bundled-bergamot.cjs`
caches verified artifacts under the ignored `build/native-vendor/bergamot/`
directory and stages `build/bergamot/` for `electron-builder` without committing
binary weights to Git. Optional extension language packs downloaded by the user
at runtime are verified against the same pinned SHA-256 digests before atomic
installation under `<appStorageBaseDir>/.config/browser-translation-packs/`.

## Native inference on Windows

The native sidecar links the CPU inference implementation from the same Mozilla
translations revision as the bundled WASM. The [source lock](../../native/bergamot-sidecar/sources.json)
records the revisions and SHA-256 digests for Marian, intgemm, SentencePiece,
ssplit, PCRE2 and the JSON protocol parser. ARM64 uses the upstream Ruy and NEON dependencies recorded in the same lock
and applies the [ARM64 patch](../../native/bergamot-sidecar/arm64.patch).
The [Windows patch](../../native/bergamot-sidecar/windows.patch)
adapts the build, shares CPU-prepared model tensors across inference workers and
adds AVX-VNNI dispatch. The executable and its manifest are staged under
`bergamot-sidecar/win32-${arch}/`. The [native license notices](NATIVE-LICENSES.txt)
accompany the executable.
