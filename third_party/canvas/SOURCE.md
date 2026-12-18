# Canvas and Skia source and notices for Windows x64

HBS uses the unmodified native module and ICU data from
[@napi-rs/canvas-win32-x64-msvc 1.0.13](https://registry.npmjs.org/@napi-rs/canvas-win32-x64-msvc/-/canvas-win32-x64-msvc-1.0.13.tgz).
The [original CycloneDX inventory](sbom.cdx.json) identifies the module
`skia.win32-x64-msvc.node`. Its SHA-256 matches the file in that archive.
The [source manifest](manifest.json) records the npm integrity, module and
inventory hashes, exact sources and the origin of each [notice](NOTICES.txt).

This software is based in part on the work of the Independent JPEG Group.
Portions of this software are copyright © 1996–2026 The FreeType Project
(https://freetype.org/). All rights reserved. The FreeType Project License
applies to FreeType 2.14.2 in this inventory.

## Get the source

1. Obtain [Canvas at the recorded revision](https://github.com/Brooooooklyn/canvas/tree/00a115d9903647f116daf86eccd2c6ba36128371)
   and its [Skia submodule](https://github.com/google/skia/tree/b94213a11b3a2edadfae89f0c57a7f4ab72772c9).
   The local `canvas` and `skia-fontations` Cargo packages come from this
   checkout, including the Fontations bridge in Skia. The Canvas package's
   Cargo version and its npm version are separate identifiers.
2. Use the source manifest's `rustRegistryPackages` URLs to download the
   127 exact crate archives. Check each SHA-256 against the manifest and
   Canvas's `Cargo.lock`, then extract the gzip-compressed tar archives.
   For example, [cfb 0.14.0](https://static.crates.io/crates/cfb/cfb-0.14.0.crate)
   is a dependency of `infer`. Its MIT copyright and permission notice is
   included under `cfb 0.14.0 / LICENSE`.
3. For the 12 libraries listed in `skiaDependencies`, follow the pinned
   repository URLs and check out the revisions in Skia's `DEPS`. Canvas
   supplies `scripts/build-skia.js` (including upstream build adjustments),
   `scripts/skia-gn-args.cjs`, `build.rs` and `scripts/generate-sbom.mjs`.
   HBS adds no patches to this native module.

The following sources are covered by the Mozilla Public License 2.0.
The links give the source archives directly. The full license is in
[NOTICES.txt](NOTICES.txt) under `1f256ecad1928805`.

- [cssparser 0.38.0](https://static.crates.io/crates/cssparser/cssparser-0.38.0.crate)
- [cssparser-macros 0.7.0](https://static.crates.io/crates/cssparser-macros/cssparser-macros-0.7.0.crate)
- [dtoa-short 0.3.5](https://static.crates.io/crates/dtoa-short/dtoa-short-0.3.5.crate)
- [selectors 0.41.0](https://static.crates.io/crates/selectors/selectors-0.41.0.crate)

## Scope and verification

The upstream inventory includes optional, build and platform-specific crates.
It does not prove which individual functions were linked. Each registry entry
uses the license declaration from that version's `Cargo.toml`. The source
manifest covers the inventory above, not unrelated components of Electron or
other target architectures.

A notice without its own URL is taken from the named path in its crate.
For crates that omit a root license, repository license links use the
revision in the archive's `.cargo_vcs_info.json`. For `selectors`, the source
header in `lib.rs` identifies the license. Gitiles links ending in
`?format=TEXT` return base64 data. Decode it before checking the original
file hash. For each notice, `originalSha256` covers the upstream bytes
(or the identified header). The 16-character reference in `NOTICES.txt`
is the SHA-256 prefix of the UTF-8 text with the byte order mark removed,
LF line endings, trailing spaces and tabs stripped, and one final newline.
Matching texts are printed once with all their source paths.

When the native package changes, verify the new npm archive and module
against the lockfile and its own inventory. Reconcile the registry hashes,
local packages and Skia revisions with that release before replacing these
records. Preserve access to the covered sources for distributed versions.
