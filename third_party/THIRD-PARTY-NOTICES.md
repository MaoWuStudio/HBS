# Third-party licenses and source availability

Third-party components retain their own copyright, license, patent and trademark
terms. HBS's MPL-2.0 does not replace those terms. The desktop distribution puts
this index and the accompanying material in `resources/third-party/`.

## Accompanying material

| Component or material | Notices and source information, relative to this index |
| --- | --- |
| Installed npm production dependencies | `npm/NOTICES.txt` retains discovered license/copyright/NOTICE texts; `npm/manifest.json` identifies exact versions, locked source archives, integrity and any unresolved notice gaps |
| SQLite 3.55.0 in better-sqlite3 13.2.0 | HBS builds the native binding with the [SQLite 3.55.0 sources](https://www.sqlite.org/2026/sqlite-src-3550000.zip), dedicated to the [public domain](https://www.sqlite.org/copyright.html). The wrapper retains its own MIT license. |
| BlockNote ariakit/core/react 0.57.0 (separately installed Documents editor) | `blocknote/SOURCE.md`, `blocknote/manifest.json` and the original package licenses; the linked versioned archives contain the preferred TypeScript sources under MPL-2.0 |
| Inter fonts supplied by BlockNote | `blocknote/inter/NOTICE`, `LICENSE.txt` and `manifest.json`; fonts retain OFL-1.1, separate from the editor's MPL |
| elkjs 0.12.2 and its ELK worker | `elkjs/SOURCE.md`, original licenses/notices and fixed source records; includes Java/Xtend/GWT source routes, not only generated JavaScript |
| Canvas / Skia for Windows | [Canvas source records and notices](canvas/SOURCE.md) cover the native module, Cargo sources and Skia dependencies. |
| PDF and document fonts, KaTeX and Codicons | [Font sources and terms](fonts/SOURCE.md) include editable Liberation archives and separate font and glyph notices. |
| Windows document conversion | [Collabora build materials and dictionary sources](collabora/SOURCE.md) accompany the converter archive. |
| MCP Apps metadata | [ZCode source correspondence](zcode/SOURCE.md), Apache license and applicable notices. |
| Patch grammar | [OpenCode source correspondence](opencode/SOURCE.md) and [Codex source history](openai-codex/SOURCE.md). |
| Sharp / Windows libvips | `sharp/SOURCE.md`, licenses, upstream build recipes and source records; includes the applicable LGPL library notices |
| Sharp / Linux and macOS libvips | [Platform build scripts and sources](https://github.com/lovell/sharp-libvips/tree/2f980c03e4bdb18da89c4761bfd9828d6b4dd158), `sharp/licenses/`, and the target-specific npm inventory. The Linux and macOS libvips packages have the same `versions.json` as `sharp/versions.json`. The Windows build verification in `sharp/SOURCE.md` only covers Windows. |
| Linux image worker | `resources/bin/NODE-LICENSE.txt` accompanies the Node.js executable. Distribution archives and checksums are listed by [Node.js](https://nodejs.org/dist/v24.22.1/). |
| Linux and macOS document interpreter | `resources/document-components/<platform>-<arch>/hbs-runtime.json` identifies the locked [standalone CPython](https://github.com/astral-sh/python-build-standalone/releases/tag/20261211), Python wheels and fonts. The interpreter, installed packages and fonts retain their accompanying notices under `lib/` and `fonts/`. |
| OpenAI Codex adaptations | `openai-codex/LICENSE`, `NOTICE`, `SOURCE.md`; HBS keeps the upstream Apache terms and records applicable adaptations |
| Microsoft ConPTY | `microsoft-conpty/LICENSE`, `SOURCE.md`, `manifest.json` |
| Windows x64 command and computer-use executables | `windows-native/NOTICES.txt` maps the Rust dependency trees to crate versions, checksums and texts. The WebP encoder includes the bindings' own `LICENSE` and the codec's `c_src/COPYING` and `c_src/PATENTS`. |
| Browser control MCP server | `resources/plugins/browser-control/runtime/MCP-SDK-LICENSE` accompanies the compiled server. The npm production inventory excludes this build dependency. |
| Electron and Chromium | `LICENSE.electron.txt` and `LICENSES.chromium.html` are next to the Windows application executable. |
| PowerShell 7.7.1 (Windows runtime) | `powershell/LICENSE`, `SOURCE.md`, `manifest.json`; the extracted `resources/powershell/win32-<arch>/` directory retains upstream `LICENSE.txt` and `ThirdPartyNotices.txt` |
| Mozilla Bergamot Translator & Firefox Translations models | `bergamot/LICENSE`, `SOURCE.md`, `manifest.json`; `resources/bergamot/` stages the verified WASM runtime and bundled `en <-> zh-Hans` `base` models under MPL-2.0. The Windows native sidecar statically links the components listed in [its license notices](bergamot/NATIVE-LICENSES.txt). |
| models.dev data | `models-dev/LICENSE`, `SOURCE.md` |
| HBS file/provider icon assets | `icons/LICENSES-icons.md`; the browser plugin also retains its own icon notice |

The npm inventory covers installed production dependencies in the lockfile.
It includes dependencies of optional editors, type declarations and code for
other platforms. For example, Windows uses the ConPTY broker and excludes the
`node-pty` binary. Multiple installation paths can refer to the same version.
Absent platform-optional packages are recorded separately. The `lazy-val`
import used by Electron tooling resolves to HBS's own `@hongbaoshu/lazy`
module under MPL-2.0. It is excluded from the third-party npm inventory.
The inventory flags missing copyright or license texts even when the package
declares an SPDX identifier.

Some packages arrive with their own third-party notices, which remain applicable.
The generated notices preserve these texts too. Source links identify how to
obtain the corresponding covered source under its own license. If HBS changes
covered source files, the distributed notice and source must reflect those
changes instead of only linking the unmodified upstream version.

## Document components and other bundled assets

The Windows Office bridge builds against `third_party/collabora/COKit.hxx`,
an unmodified copy of the [Collabora Office header](https://github.com/CollaboraOnline/online.mirror/blob/6494cb531b8eb2076901bb04a97f9b37376150d6/engine/include/COKit/COKit.hxx)
under [MPL 2.0](https://www.mozilla.org/MPL/2.0/). Its original notice is preserved.

Windows x64 ships HBSOfficeRuntime and COConvert in a separate ZIP under
`resources/document-components/`. HBS builds them from
[Collabora Office source](https://github.com/CollaboraOnline/online.mirror/tree/6494cb531b8eb2076901bb04a97f9b37376150d6).
The ZIP includes `LICENSE.html`, `license.txt`, `NOTICE`, the upstream EULA
and the software bill of materials in `sbom/`. Its `hbs-source/` directory
contains the source revisions, patches, modified source files, converter build
target and Visual C++ runtime notice. Retain these materials after extraction.

Linux and macOS use a separately installed copy of LibreOffice for document
layout and spreadsheet recalculation.

Office plugin runtimes and managed Python packages keep their component-specific
license files and source records. PDF.js's legal files accompany its decoder,
font, CMap and ICC assets under the application's `pdf-preview/` directory. The
Office runtime's locked Noto font has its own OFL notice. These materials have
separate distribution paths rather than being relicensed as HBS source.

## Release maintenance

Run `npm run prepare:third-party-notices` after changing installed production
dependencies. The normal `prebuild` and `preflight` entries regenerate the npm
inventory without network access. Refresh component-specific source records when
their versions or builds change, including native libraries and generated code.
Preserve source mirrors if a referenced upstream source becomes unavailable.

Before releasing, check the actual target architecture's source and binary
contents against this material. Legal-resource copy verification is useful
evidence of delivery configuration; it does not test installation, library
replacement, every build dependency or the completeness of the entire third-party
source closure. Component SOURCE files record the verification already performed
and the remaining boundaries.
