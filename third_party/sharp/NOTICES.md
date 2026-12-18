# Sharp / libvips third-party notices

This HBS Windows x64 distribution uses Sharp 0.35.6 and libvips 8.18.8.
Sharp's JavaScript/native binding is under Apache-2.0. The supplied Windows
native package declares `Apache-2.0 AND LGPL-3.0-or-later` because it includes
libraries with their own licenses. HBS does not replace those licenses with
its own project license. Original copyright, permission and disclaimer texts
are retained in `licenses/` and the unmodified
[Windows package README](README-sharp-win32-x64.md).

Copyright 2013 Lovell Fuller and others.

This software is based in part on the work of the Independent JPEG Group.
This software is based in part on the work of the FreeType Team.

The upstream FreeType license and attribution are retained in
`licenses/freetype/LICENSE.TXT` and `licenses/freetype/docs/FTL.TXT`.
The MozJPEG / libjpeg-turbo terms, including the IJG notice, are retained in
`licenses/mozjpeg/LICENSE.md` and `licenses/mozjpeg/README.ijg`.

## Source, modification and replacement rights

The LGPL libraries and their corresponding source routes, upstream patches
and build recipes are identified in [SOURCE.md](SOURCE.md),
[source-lock.json](source-lock.json), and [rust-source-lock.json](rust-source-lock.json).
The full GPLv3 and LGPLv3 texts are supplied as `licenses/GPL-3.0.txt` and
`licenses/LGPL-3.0.txt`; original LGPLv2.1 texts and other applicable library
licenses are also retained. HBS terms do not restrict modification of the
LGPL portions or reverse engineering for debugging such modifications.
Actual replacement/relinking and source-delivery verification for a final
HBS package is described in SOURCE.md; no unperformed verification is implied.

## License-file scope

Each named library's `licenseFiles` in `source-lock.json` identifies its
original files. This includes libvips' embedded libnsgif MIT notice, Cairo's
alternative license texts, AOM/WebP patent notices and original author lists
where supplied. Presence of an alternative or source/test license text in
this directory does not apply that license to all HBS code.

`licenses/librsvg-rust-dependencies-NOTICES.txt` preserves legal files from
the exact crate archives in librsvg's Cargo.lock. It is a superset including
optional, build and test dependencies. The Rust source lock records declared
licenses and original legal-file offsets/hashes, and identifies packages
whose archive has no root legal file; no missing copyright notice is invented.
