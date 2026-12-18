# Microsoft ConPTY distribution

HBS distributes `conpty.dll` and `OpenConsole.exe` from Microsoft's
[Microsoft.Windows.Console.ConPTY 1.25.260930003](https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY/1.25.260930003)
NuGet package. The package declares the MIT license; `LICENSE` is the upstream
[Microsoft Terminal license](https://github.com/microsoft/terminal/blob/main/LICENSE).

`manifest.json` fixes the official package URL, archive SHA-256, exact archive
entries and per-file SHA-256 for x64 and arm64. `prepare-user-terminal-conpty.cjs`
downloads at build time into the ignored Native vendor cache, verifies the archive,
and extracts only those entries. `build-runtime-command-broker.cjs` verifies the
files again before publishing the existing Native bundle manifest. There is no
runtime download or discovery through PATH, the workspace or Windows Terminal.

The broker uses these components only for the existing `host_owned` user-terminal
entry. The model command and restricted runner paths retain system ConPTY. The
Native loader verifies adjacent canonical paths and the compiled-in vendor hashes,
holds read-only file leases, and loads the DLL with an explicit absolute path and
restricted dependency search. Missing or invalid components produce an explicit
user-terminal launch failure; there is no fallback to the incompatible system host.

Tested on Windows 10.0.26300 x64 with Claude Code 2.1.300. Microsoft declares
Windows 10 build 17763 or newer; other Windows builds and arm64 have not been
exercised locally. Installation-package verification remains a release task.
