// SPDX-License-Identifier: MPL-2.0
import { validViewImageFixtures } from '../../../providers/assets/test-support/view-image-fixtures'

export const notebookImageFixture = validViewImageFixtures[0]
export const notebookFixture = {
  nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { name: 'python3' } },
  cells: [
    { id: 'intro', cell_type: 'markdown', metadata: {}, source: ['# 中文😀\n', '![plot](attachment:plot.png)'],
      attachments: { 'plot.png': { 'image/png': notebookImageFixture.base64 } } },
    { id: 'code', cell_type: 'code', metadata: {}, execution_count: 3, source: ['print("stored output")\n'], outputs: [
      { output_type: 'stream', name: 'stdout', text: ['中文', ' output\n'] },
      { output_type: 'display_data', data: {
        'text/plain': ['plot'], 'image/png': notebookImageFixture.base64,
        'text/html': ['<script>never execute this</script>'],
        'application/json': { toolName: 'file_read', data: { retained: true } },
      }, metadata: {} },
      { output_type: 'error', ename: 'ValueError', evalue: 'stored failure', traceback: ['first line', 'second line'] },
    ] },
    { id: 'raw', cell_type: 'raw', metadata: {}, source: 'raw cell' },
  ],
}
export const notebookFixtureBytes = Buffer.from(JSON.stringify(notebookFixture))

// Keep these literals out of JavaScript numbers when constructing the source.
export const notebookNumberFixtureBytes = Buffer.from(notebookFixtureBytes.toString('utf8')
  .replace('"execution_count":3', '"execution_count":9007199254740993')
  .replace('"retained":true', '"retained":true,"integer":9007199254740993,"fraction":0.12345678901234567890,"overflow":1e400,"underflow":1e-400,"ordinary":1.25,"exponent":1e3'))
