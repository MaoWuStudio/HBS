# SQLite for the Electron binding

The archive `sqlite-3.55.0.zip` contains only `sqlite3.c`, `sqlite3.h` and
`sqlite3ext.h`. They are generated from the [SQLite 3.55.0 source tree](https://www.sqlite.org/2026/sqlite-src-3550000.zip)
under SQLite's [public domain dedication](https://www.sqlite.org/copyright.html).
The [official download page](https://www.sqlite.org/download.html) published the
SHA3-256 recorded in [generate.py](generate.py). The native build verifies the
generated archive's SHA-256 before extraction.

The parser must be generated with `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` for
`DELETE … LIMIT` to work. The generator uses the options from the installed
`better-sqlite3@13.2.0` package's `deps/defines.gypi`. The month and year constants
from its `1208.patch` are already present in this SQLite release.

## Regeneration

With the locked wrapper installed, run the following from the repository root
on Linux or WSL with Python 3, unzip, Make and a C compiler.

```sh
python3 third_party/sqlite/generate.py /path/to/sqlite-src-3550000.zip
```

Compare the generated sources before updating the archive digest in
[ensure-electron-native.cjs](../../scripts/build/ensure-electron-native.cjs).
Then run `npm run rebuild:native` and `npm run ensure:electron-native` on each
target platform. Normal installs use the checked-in archive directly.
