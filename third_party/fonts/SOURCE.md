# Fonts and icon fonts

The notices below apply to the font files distributed with HBS. The licenses of
the JavaScript packages that carry them apply separately. Package archives and
integrity values are listed in the [npm inventory](../npm/manifest.json).

## Liberation Sans and Liberation Sans Narrow

HBS uses the unmodified Regular, Bold, Italic and BoldItalic faces from each
of the two releases below. They carry [GPL version 2](licenses/GPL-2.0.txt)
with the [Liberation Fonts terms and exceptions](licenses/Liberation-License.txt).
The exception covers embedding the unaltered font in documents. When
redistributing the fonts, keep the terms and corresponding source together.

| Font | Distributed by | Complete editable source included here | Upstream source |
| --- | --- | --- | --- |
| Liberation Sans 1.07.4 | [PDF.js 6.5.438](https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz), `standard_fonts/LiberationSans-*.ttf` | [Liberation Fonts 1.07.4](sources/fonts-liberation_1.07.4.orig.tar.gz) | [Original source mirrored by Debian](https://deb.debian.org/debian/pool/main/f/fonts-liberation/fonts-liberation_1.07.4.orig.tar.gz) |
| Liberation Sans Narrow 1.07.6 | Collabora Office for Windows, `share/fonts/truetype/LiberationSansNarrow-*.ttf` | [Liberation Sans Narrow 1.07.6](sources/liberation-sans-narrow-1.07.6.tar.gz) | [Liberation Fonts project, tag 1.07.6](https://codeload.github.com/liberationfonts/liberation-sans-narrow/tar.gz/refs/tags/1.07.6) |

Liberation Sans carries the Red Hat, Inc. copyright notice and Liberation Sans
Narrow carries the Oracle and/or its affiliates notice. Each source archive
includes `AUTHORS`, `License.txt` and `COPYING`. Both sources are unmodified.
The 1.07.4 source release also includes other faces. Use its Sans files for
PDF.js and the separate 1.07.6 archive for Narrow.

The four Narrow fonts in Collabora Office 26.04.6.4-hbs.2 match the
[1.07.6 TTF archive](https://gerrit.collaboraoffice.com/src/liberation-narrow-fonts-ttf-1.07.6.tar.gz)
byte for byte. That release retains 1.07.5 in the fonts' internal version
fields. The office component's HTML inventory labels Narrow as OFL-1.1.
The Narrow archive's own `License.txt` and `COPYING` specify the Liberation
terms and GPL v2. The OFL treatment of newer Liberation 2.x fonts does not
apply to these two 1.x releases.

### Rebuilding from source

Check the SHA-256 of the desired archive, extract it, then run `make ttf-dir`
from the extracted directory with GNU Make and FontForge on the path.
The Makefile runs `scripts/fontexport.pe` against the editable files in
`src/*.sfd`. The outputs go into `liberation-fonts-ttf-1.07.4/` or
`liberation-narrow-fonts-ttf-1.07.6/`. FontForge versions and timestamps
can affect the bytes of a rebuilt font.

| Archive | SHA-256 |
| --- | --- |
| `fonts-liberation_1.07.4.orig.tar.gz` | `ad98b7498dc2992f7f0868f79b65ce4a720a3acdb63ab3f1f1cb6881117a5406` |
| `liberation-sans-narrow-1.07.6.tar.gz` | `d51c4f321bd108e800638d15c80fada2eb92e3411627bfcfa785c2542d4df8a0` |

## KaTeX math fonts

[KaTeX 0.18.10](https://registry.npmjs.org/katex/-/katex-0.18.10.tgz)
includes 20 faces in TTF, WOFF and WOFF2 formats under `dist/fonts/KaTeX_*`.
HBS uses these fonts without changing their designs. The font metadata credits
Design Science, Inc. (2009–2010) and Khan Academy (2014–2018).
See the [copyright, reserved font names and SIL Open Font License 1.1](licenses/KaTeX-OFL-1.1.txt).

## Visual Studio Code Codicons

[Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft Corporation
and contributors are distributed through
[Monaco Editor 0.57.0](https://registry.npmjs.org/monaco-editor/-/monaco-editor-0.57.0.tgz)
(font version 1.15) and
[Playwright Core 1.64.1](https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.1.tgz)
(font version 1.11). HBS bundles the upstream icon fonts without altering
the glyphs. Asset names may include a build hash.

The icons are licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The [upstream license and credits](licenses/Codicons-CC-BY-4.0.txt) also
credit the Git logo by Jason Long
under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
