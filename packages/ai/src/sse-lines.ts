// SPDX-License-Identifier: MPL-2.0
/** A transport chunk can end inside a UTF-8 character, CRLF or a large data line. */
export class SseLines {
  private readonly decoder = new TextDecoder('utf-8')
  private fragments: string[] = []
  private endedWithCR = false;

  *read(bytes?: Uint8Array): Generator<string> {
    const text = bytes === undefined ? this.decoder.decode() : this.decoder.decode(bytes, { stream: true })
    let start = this.endedWithCR && text.startsWith('\n') ? 1 : 0
    if (text.length || bytes === undefined) this.endedWithCR = text.endsWith('\r')
    const separator = /\r\n|[\r\n]/g
    separator.lastIndex = start
    for (let match = separator.exec(text); match; match = separator.exec(text)) {
      yield this.complete(text.slice(start, match.index))
      start = separator.lastIndex
    }
    if (start < text.length) this.fragments.push(text.slice(start))
    if (bytes === undefined && this.fragments.length) yield this.complete('')
  }

  private complete(tail: string): string {
    let line = tail
    if (this.fragments.length) {
      if (tail) this.fragments.push(tail)
      line = this.fragments.join('')
      this.fragments = []
    }
    return line
  }
}
