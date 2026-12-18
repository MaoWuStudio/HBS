#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Package a committed snapshot without mounting the checkout in Docker. Neither
# a local .env nor a Windows node_modules directory can enter the build context.
set -euo pipefail
cd "$(dirname -- "$0")/../.."
commit=$(git rev-parse --verify HEAD)
version=$(git show "$commit:.node-version")
image="hbs-linux-builder:node-$version"
git show "$commit:scripts/build/linux.Dockerfile" | docker build --build-arg NODE_VERSION="$version" -t "$image" -
mkdir -p release
output=$(mktemp -d "release/linux-${commit:0:8}-XXXXXXXX")
echo "Building $commit into $output"
git archive --format=tar "$commit" | docker run --rm -i -e HBS_BUILD_COMMIT="$commit" "$image" sh -ec '
  cd "$(mktemp -d)"
  tar -xf -
  {
    npm ci --no-audit --no-fund
    npm run build
    npm run check:desktop-release
  } >&2
  cd release/linux
  tar -cf - -- ./*.AppImage ./*.deb SHA256SUMS
' | tar -C "$output" --touch -xf -
(cd "$output" && sha256sum --check SHA256SUMS)
echo "Linux artifacts: $output"
