# PowerShell distribution

HBS distributes the official self-contained Windows archive of
[PowerShell 7.7.0](https://github.com/PowerShell/PowerShell/releases/tag/v7.7.0)
under `resources/powershell/win32-<arch>/` on Windows builds. PowerShell is
released by Microsoft under the MIT license (`LICENSE`); the extracted runtime
retains its upstream `LICENSE.txt` and `ThirdPartyNotices.txt` alongside
`pwsh.exe` for bundled .NET and third-party runtime dependencies.

`manifest.json` pins the exact release tag, official GitHub release URLs and
archive SHA-256 digests for `x64` and `arm64`. `scripts/build/prepare-bundled-powershell.cjs`
downloads the archive at build time into the ignored `build/native-vendor/powershell/`
cache, verifies the SHA-256 digest before extraction, checks the `pwsh.exe` PE
architecture and accompanying notice files, and stages `build/powershell/win32-<arch>/`
for `electron-builder`. Runtime shell resolution prefers a user-installed
non-Store `pwsh.exe` when present and falls back to this bundled runtime before
legacy Windows PowerShell 5.1.
