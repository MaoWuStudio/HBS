// SPDX-License-Identifier: MPL-2.0
/** Resolve application-installed parsers in Main, never from a document path. */
function resolveOfficePreviewDependencies() {
  return {
    xlsx: require.resolve('xlsx'),
    mammoth: require.resolve('mammoth'),
    zip: require.resolve('fflate'),
    xml: require.resolve('fast-xml-parser'),
  }
}

module.exports = { resolveOfficePreviewDependencies }
