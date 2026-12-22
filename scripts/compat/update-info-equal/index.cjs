// SPDX-License-Identifier: MPL-2.0
// electron-updater compares the two downloaded metadata records before cache reuse.
// Keep the two-argument contract and Node's strict prototype checks.
const { isDeepStrictEqual } = require('node:util')

module.exports = (left, right) => isDeepStrictEqual(left, right)
