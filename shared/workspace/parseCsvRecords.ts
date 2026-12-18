// SPDX-License-Identifier: MPL-2.0
export function parseCsvRecords(content: string, onInvalidRow?: () => void): string[][] {
  const rows: string[][] = []
  let cells: string[] = []
  let current = ''
  let insideQuotes = false
  let recordStarted = false
  let afterQuote = false, invalid = false
  const finish = () => {
    if (!recordStarted) return
    if (onInvalidRow && (invalid || insideQuotes)) onInvalidRow()
    else rows.push([...cells, current])
  }

  for (let index = 0; index < content.length; index += 1) {
    const char = content[index]
    const next = content[index + 1]

    if (char === '"') {
      recordStarted = true
      if (insideQuotes && next === '"') {
        current += '"'
        index += 1
        continue
      }
      if (!insideQuotes && (current.length || afterQuote)) invalid = true
      afterQuote = insideQuotes
      insideQuotes = !insideQuotes
      continue
    }

    if (char === ',' && !insideQuotes) {
      afterQuote = false
      cells.push(current)
      current = ''
      recordStarted = true
      continue
    }

    // A quoted field may contain any line ending. Only an unquoted line ending
    // terminates a record; blank separator lines retain the existing behavior.
    if (!insideQuotes && (char === '\r' || char === '\n')) {
      finish()
      invalid = false; afterQuote = false
      cells = []
      current = ''
      recordStarted = false
      if (char === '\r' && next === '\n') index += 1
      continue
    }

    if (!insideQuotes && afterQuote) invalid = true
    current += char
    recordStarted = true
  }

  finish()
  return rows
}
