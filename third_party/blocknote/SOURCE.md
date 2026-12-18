# BlockNote source availability

HBS uses the following BlockNote packages under the Mozilla Public License,
version 2.0. The following archives provide the TypeScript source for each
component. For Core, extract `packages/core/` from the upstream v0.57.0 release
archive. The Ariakit and React npm archives include their TypeScript sources.

| Package | Version | Source archive | Retained upstream license |
| --- | --- | --- | --- |
| `@blocknote/ariakit` | 0.57.0 | https://registry.npmjs.org/@blocknote/ariakit/-/ariakit-0.57.0.tgz | `ariakit/LICENSE` |
| `@blocknote/core` | 0.57.0 | https://codeload.github.com/TypeCellOS/BlockNote/tar.gz/75595c3702959a80e1d8e421411b96132ca29957 | `core/LICENSE`, `core/NOTICE.txt` |
| `@blocknote/react` | 0.57.0 | https://registry.npmjs.org/@blocknote/react/-/react-0.57.0.tgz | `react/LICENSE` |

`manifest.json` records the npm integrity values from HBS's package-lock, source
archive SHA-256, available per-package registry gitHead values, and hashes of the
retained license files. Do not assume all packages were built at the same Git
revision: use each exact source archive as the primary package identity.

Upstream project: https://github.com/TypeCellOS/BlockNote

On 2026-11-20, all three npm distribution archives were downloaded from the
official registry and matched their locked SHA-512 integrity. Every archived
file matched the installed copy. For Core, the manifest also records the
distribution archive and the separate upstream source revision. HBS uses the
packages through their APIs; HBS's surrounding editor integration is separate
from the covered upstream files. If covered files are changed in a later build,
the corresponding modified source must be made available with an updated notice.

The original package license files are retained without editing. Their source
copyright and other notices remain applicable. This notice does not replace
licenses of BlockNote's dependencies or included assets; see the accompanying npm
notices and the notices retained in the source archives.

The editor also imports BlockNote's Inter font CSS and WOFF/WOFF2 assets.
These fonts have separate OFL-1.1 terms: `inter/NOTICE`, `inter/LICENSE.txt`
and `inter/manifest.json` retain their copyright, exact font version and source.
The font name tables identify Inter 3.019, Git `0a5106e0b`; do not label the
fonts MPL merely because they arrive through the MPL-licensed editor package.

In the desktop distribution these materials are located under
`resources/third-party/blocknote/`. The source archives are provided separately
through the URLs above; they need not be inside the executable archive to be
available to recipients. Release maintainers must keep this notice consistent
with the actual versions distributed and preserve a source mirror if an upstream
URL becomes unavailable.
