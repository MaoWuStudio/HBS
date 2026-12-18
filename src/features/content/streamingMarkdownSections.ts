// SPDX-License-Identifier: MPL-2.0
// Keep the lexical state at the last completed line. React may replay renders
// or replace a reply, so only an exact append can continue the previous scan.
export function createStreamingMarkdownSectioner() {
  let previous = '', scan = 0, searched = 0, start = 0, fence = '', blank = false, table = false, html = false
  let globalReference = false, referenceTail = ''
  const sealed: string[] = []
  const inspect = (line: string, offset: number, source: string) => {
    if (line.endsWith('\r')) line = line.slice(0, -1)
    const marker = /^ {0,3}(\x60{3,}|~{3,}|\${2,})([^\n]*)$/u.exec(line)
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && /^[ \t]*$/u.test(marker[2]!)) fence = ''
      return
    }
    if (/^[ \t]*$/u.test(line)) { blank = true; return }
    const nextTable = line.includes('|')
    const continuation = /^(?:[ \t]|>|\d{1,9}[.)](?:\s|$)|[-+*](?:\s|$))/u.test(line)
    if (blank && !continuation && !nextTable && !table && offset - start >= 1024) {
      sealed.push(source.slice(start, offset))
      start = offset
    }
    if (/^\s*</u.test(line)) { html = true; return }
    table = nextTable
    blank = false
    if (marker) {
      const sequence = marker[1]!
      // A tilde fence allows tildes in its info string. Backtick and math
      // fences reject an info string containing another opening character.
      if (sequence[0] === '~' || !marker[2]!.includes(sequence[0]!)) fence = sequence
    }
  }
  return (source: string): string[] | null => {
    if (!source.startsWith(previous)) {
      previous = ''; scan = searched = start = 0; fence = ''; blank = table = html = globalReference = false
      referenceTail = ''; sealed.length = 0
    }
    const appended = referenceTail + source.slice(previous.length)
    previous = source
    // A later definition or document-local link invalidates all sections. Keep
    // an incomplete marker across chunks, including arbitrary whitespace.
    globalReference ||= /\]:|(?:\]\(\s*<?#)|(?:href\s*=\s*["']#)/iu.test(appended)
    referenceTail = globalReference ? '' : (/(?:\]|\]\(\s*<?|h|hr|hre|href\s*(?:=\s*["']?)?)$/iu.exec(appended)?.[0] ?? '').replace(/\s+/gu, ' ')
    if (globalReference || source.length < 4096) return null
    // Only search new bytes for the next newline, even for a very long line.
    for (let end = source.indexOf('\n', searched); !html && end >= 0; end = source.indexOf('\n', scan)) {
      inspect(source.slice(scan, end), scan, source)
      scan = end + 1
    }
    searched = source.length
    // Incomplete lines can still turn into a fence/table. Stage their boundary
    // only for this render and revisit the line when its newline arrives.
    if (!html && !fence && blank && !table && scan - start >= 1024 && scan < source.length) {
      const line = source.slice(scan)
      if (/\S/u.test(line) && !/^(?:[ \t]|>|\d{1,9}[.)](?:\s|$)|[-+*](?:\s|$))/u.test(line) && !line.includes('|')) {
        return [...sealed, source.slice(start, scan), line]
      }
    }
    return sealed.length ? [...sealed, source.slice(start)] : null
  }
}
