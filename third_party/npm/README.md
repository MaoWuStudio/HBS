# npm license and notice collection

`NOTICES.txt` and `manifest.json` are generated from the current installed
production dependencies recorded in the root `package-lock.json`. Regenerate
them after installing the dependencies for each release target:

```sh
node scripts/generate-third-party-notices.mjs
```

For verification without replacing these outputs, pass `--output <directory>`.
The generator uses local files only and writes those two fixed output files;
it does not install dependencies, fetch licenses, or remove directories.

The collection excludes development-only lock entries and HBS workspaces.
Packages not installed on this target are listed separately. It recursively
collects LICENSE, LICENCE, NOTICE, COPYING, COPYRIGHT and third-party notice
files, including nested `dist`, font and WASM notices. Nested `node_modules`
packages are collected through their own lock entries; `.git` is excluded.
Selected files retain their complete bytes, with SHA-256 hashes and byte lengths
in the manifest. Original upstream files are not changed; any assembled notice
has an explicit origin and documented inputs. No content is silently truncated.

When an installed package has no separate legal file, the generator preserves
README license evidence. A full MIT notice with copyright, grant, retention
condition and disclaimer in a README counts as collected legal material;
a license name or link alone remains unresolved. Legacy `licenses` metadata
is retained rather than replaced with an invented copyright statement.

`supplemental/` retains upstream legal files omitted from specific published
packages. Its manifest records the exact package version and tarball integrity,
upstream revision, evidence used to identify it, source URL and file hash.
The generator applies these files only when both version and integrity match.
To add or update an entry, inspect that version's upstream materials and retain
the original legal text and provenance. A notice assembled from a package's own
copyright and designated license service must identify that derivation; it is
not an original file from the npm archive. Do not substitute an unrelated
package's notice or an unverified template. npm provenance statements
used here were checked for matching subject digests and source commits; their
signatures were not independently verified during this collection work.

For [format 0.2.2](supplemental/format-0.2.2/SOURCE.md), the assembled LICENSE
retains the package's original copyright with the MIT terms from its author's
designated license service. The source inputs accompany the notice.

The generator still reports collection gaps if they occur in another installation
or after a version change. A run with zero unresolved collection items does not
certify complete compliance: source delivery, native-library dependencies, font
conditions and final distribution contents require their own checks. This is a
notice-delivery aid, not complete license clearance or a source offer.
