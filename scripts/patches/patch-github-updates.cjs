// SPDX-License-Identifier: MPL-2.0
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// electron-updater 6.8.11 takes the first Atom entry unconditionally when a
// stable client opts into prereleases. Preserve its other channel policies.
const directory = path.resolve(__dirname, '../../node_modules/electron-updater')
const { version } = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
if (version !== '6.8.11') {
  throw new Error(`[github-updates] Expected electron-updater 6.8.11, found ${version}. Review GitHub release selection.`)
}

const filename = path.join(directory, 'out/providers/GitHubProvider.js')
const originalHash = '17c0ae98c1fb7943057fe88c0cc951a84acc81988813dba1aca20e911f82f601'
const patchedHash = 'd904f7dc67affa0da2394803e6a924dc5b82a854afa9f06e00b89888c64a7695'
const sha256 = source => createHash('sha256').update(source).digest('hex')
const source = fs.readFileSync(filename, 'utf8')
const digest = sha256(source)
if (digest !== patchedHash) {
  if (digest !== originalHash) throw new Error('[github-updates] Unexpected GitHubProvider.js content.')
  const start = source.indexOf('                    // allowPrerelease=true')
  const end = source.indexOf('\n                }', start)
  const selection = `                    // HBS also publishes Office archives. Only application versions have update metadata.
                    for (const entry of feed.getElements("entry")) {
                        const href = entry.elementOrNull("link")?.attributes?.href;
                        const match = href && hrefRegExp.exec(href);
                        if (match && semver.valid(match[1])) {
                            latestRelease = entry;
                            tag = match[1];
                            break;
                        }
                    }`
  const patched = source.slice(0, start) + selection + source.slice(end)
  if (sha256(patched) !== patchedHash) throw new Error('[github-updates] Unexpected patched GitHubProvider.js content.')
  fs.writeFileSync(filename, patched)
}
