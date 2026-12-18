// SPDX-License-Identifier: MPL-2.0
import { Children, cloneElement, isValidElement, type ReactNode } from 'react'

/** Split highlighted React text at logical newlines, retaining nested syntax spans. */
export function splitCodeLines(children: ReactNode): ReactNode[][] {
  const lines: ReactNode[][] = [[]]
  Children.forEach(children, (child, childIndex) => {
    const parts = typeof child === 'string' || typeof child === 'number'
      ? String(child).split('\n').map((text) => [text])
      : isValidElement<{ children?: ReactNode }>(child)
        ? splitCodeLines(child.props.children).map((line, index) => [cloneElement(child, { key: `${childIndex}:${index}` }, ...line)])
        : [[]]
    parts.forEach((part, index) => {
      if (index > 0) lines.push([])
      lines[lines.length - 1].push(...part)
    })
  })
  return lines
}
