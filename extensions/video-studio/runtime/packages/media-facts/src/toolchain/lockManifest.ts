// SPDX-License-Identifier: MPL-2.0
export interface LockedToolchain {
  readonly url: string
  readonly sha256: string
  readonly ffmpeg: string
  readonly ffprobe: string
}

// Pin release assets and their archive digests together. Preserve the sibling libraries at extraction.
function sharedBuild(platform: string, sha256: string): LockedToolchain {
  const directory = `ffmpeg-n8.1.2-21-gce3c09c101-${platform}-lgpl2-shared-8.1`
  const windows = platform.startsWith('win')
  const release = 'https://github.com/tqk2811/FFmpegBuild/releases/download/Release-2026-07-17'
  return {
    url: `${release}/${directory}.${windows ? 'zip' : 'tar.xz'}`,
    sha256,
    ffmpeg: `${directory}/bin/ffmpeg${windows ? '.exe' : ''}`,
    ffprobe: `${directory}/bin/ffprobe${windows ? '.exe' : ''}`,
  }
}

function macBuild(arch: string, sha256: string): LockedToolchain {
  const release = 'https://github.com/serversideup/ffmpeg-lgpl-builds/releases/download/v8.1.2-27'
  return { url: `${release}/ffmpeg-8.1.2-${arch}-apple-darwin.tar.gz`, sha256, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }
}

export const lockedToolchains: Readonly<Record<string, LockedToolchain>> = {
  'win32-x64': sharedBuild('win64', 'c05ac78cf4f7be591ba2c7ca2f7146d692dc48607d86e8f5d8967341c121f7c4'),
  'win32-arm64': sharedBuild('winarm64', 'c9d791e3638478205dd12c68fdd153e3029376a53c54e0c280af21b7f5652e36'),
  'linux-x64': sharedBuild('linux64', '3b3a01e9176507cada2fa54412564062e937df8951a7bf48ce798ad12f65d3ca'),
  'linux-arm64': sharedBuild('linuxarm64', 'eb9ea73bf2ae71330e4f325d7cc2734a7c77268d1487e3c605eac49181eddf21'),
  'darwin-x64': macBuild('x86_64', '51ac761dde58a600bb685a5d2510ae38d6ade1f62ef2ef556263c67cb69f2b00'),
  'darwin-arm64': macBuild('aarch64', 'ac0babf65798bf681da1dc81c4fe4ae049d0d26e161410174b0e120e3e783332'),
}
