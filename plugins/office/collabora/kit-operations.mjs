// SPDX-License-Identifier: MPL-2.0
// Runs only in COKit's embedded JS UNO context. JSON input is bound by the
// compiled worker. Keep these operations closed over no host globals.
/* global uno */
export default function kitOperation(request) {
  const api = uno.idl.com.sun.star
  const desktop = api.frame.Desktop.create(uno.componentContext)
  const doc = desktop.getCurrentComponent()
  const cell = (sheet, address) => doc.getSheets().getByName(sheet).getCellRangeByName(address)
  function writerRange(range, cursor) {
    cursor.gotoRange(range.getStart(), false)
    const start = cursor.getPage()
    const position = cursor.getPosition()
    cursor.gotoRange(range.getEnd(), false)
    return { start, end: cursor.getPage(), position }
  }
  function writerFields() {
    const fields = [], indexes = []
    const items = doc.getTextFields().createEnumeration()
    while (items.hasMoreElements()) {
      const field = items.nextElement()
      fields.push({ command: field.getPresentation(true), display: field.getPresentation(false) })
    }
    const list = doc.getDocumentIndexes()
    for (let i = 0; i < list.getCount(); ++i) {
      const index = list.getByIndex(i)
      indexes.push({ type: index.getServiceName(), text: index.getAnchor().getString() })
    }
    return { fields, indexes }
  }
  switch (request.op) {
    case 'fields':
      return writerFields()
    case 'refresh': {
      const indexes = doc.getDocumentIndexes()
      doc.getTextFields().refresh()
      for (let i = 0; i < indexes.getCount(); ++i) indexes.getByIndex(i).update()
      doc.getTextFields().refresh()
      return writerFields()
    }
    case 'bookmarks': {
      // Writer's view cursor counts physical pages. A real reference field
      // supplies the formatted label, including a section's numbering offset.
      const names = doc.getBookmarks()
      const text = doc.getText()
      const probe = doc.createInstance('com.sun.star.text.textfield.GetReference')
      const short = value => new uno.Any(uno.type.short, value)
      const results = []
      text.insertTextContent(text.getEnd(), probe, false)
      try {
        probe.setPropertyValue('ReferenceFieldSource', short(api.text.ReferenceFieldSource.BOOKMARK))
        probe.setPropertyValue('ReferenceFieldPart', short(api.text.ReferenceFieldPart.PAGE_DESC))
        for (const name of request.names) {
          if (!names.hasByName(name)) {
            results.push({ name, missing: true })
            continue
          }
          const caption = names.getByName(name).getAnchor().getString()
          probe.setPropertyValue('SourceName', name)
          doc.getTextFields().refresh()
          probe.update()
          results.push({ name, caption, label: probe.getPresentation(false) })
        }
      } finally {
        probe.dispose()
      }
      return results
    }
    case 'find': {
      const cursor = doc.getCurrentController().getViewCursor()
      const descriptor = doc.createSearchDescriptor()
      descriptor.setSearchString(request.text)
      descriptor.setPropertyValue('SearchCaseSensitive', true)
      const matches = doc.findAll(descriptor)
      const hits = []
      for (let i = 0; i < matches.getCount(); ++i) {
        hits.push(writerRange(matches.getByIndex(i), cursor))
      }
      return hits
    }
    case 'writerLayout': {
      const cursor = doc.getCurrentController().getViewCursor()
      const items = doc.getText().createEnumeration()
      const paragraphs = [], tables = [], issues = []
      let previous
      while (items.hasMoreElements()) {
        const item = items.nextElement()
        if (item.supportsService('com.sun.star.text.Paragraph')) {
          const paragraph = paragraphs.length + 1
          const level = item.getPropertyValue('OutlineLevel')
          const range = writerRange(item, cursor)
          const text = item.getString()
          paragraphs.push({ paragraph, level, text, style: item.getPropertyValue('ParaStyleName'), ...range })
          if (text.trim()) {
            if (previous && previous.level > 0 && previous.end < range.start) {
              issues.push({ type: 'possible_orphan_heading', paragraph: previous.paragraph, page: previous.end })
            }
            previous = paragraphs[paragraphs.length - 1]
          }
        } else if (item.supportsService('com.sun.star.text.TextTable')) {
          const pages = new Set()
          for (const name of item.getCellNames()) {
            const range = writerRange(item.getCellByName(name), cursor)
            pages.add(range.start)
            pages.add(range.end)
          }
          const name = item.getName()
          const numbers = [...pages].sort((a, b) => a - b)
          tables.push({ name, pages: numbers })
          if (previous && previous.level > 0 && previous.end < numbers[0]) {
            issues.push({ type: 'possible_orphan_heading', paragraph: previous.paragraph, page: previous.end })
          }
          previous = undefined
          if (pages.size > 1) issues.push({ type: 'table_across_pages', name, pages: numbers })
        }
      }
      return { paragraphs, tables, issues, scope: 'main_text_excluding_table_paragraphs' }
    }
    case 'slide': {
      const page = doc.getDrawPages().getByIndex(request.slide - 1)
      const shapes = []
      for (let i = 0; i < page.getCount(); ++i) {
        const object = page.getByIndex(i)
        const { X, Y } = object.getPosition()
        const { Width, Height } = object.getSize()
        shapes.push({ number: i + 1, name: object.getName(), type: object.getShapeType(),
          bounds: [X, Y, Width, Height], text: typeof object.getString === 'function' ? object.getString() : '' })
      }
      return { shapes, unit: '1/100 mm' }
    }
    case 'sheetRegion':
      return cell(request.sheet, request.range).getRangeAddress()
    case 'references': {
      // XFormulaQuery merges marks on the source sheet even when the
      // referenced cells belong to a different sheet. Preserve the sheet
      // and relative flags from the engine's compiled formula instead.
      const sheets = doc.getSheets()
      const names = sheets.getElementNames()
      const flags = api.sheet.ReferenceFlags
      const formulas = []
      const namedRanges = new Map()
      function namedRange(scope, key) {
        if (!namedRanges.has(scope)) {
          const owner = scope < 0 ? doc : sheets.getByIndex(scope)
          const collection = owner.getPropertyValue('NamedRanges')
          const entries = new Map()
          for (const name of collection.getElementNames()) {
            const entry = collection.getByName(name)
            entries.set(entry.getPropertyValue('TokenIndex'), entry)
          }
          namedRanges.set(scope, entries)
        }
        return namedRanges.get(scope).get(key)
      }
      for (let index = 0; index < names.length; index++) {
        const ranges = sheets.getByIndex(index).queryContentCells(api.sheet.CellFlags.FORMULA)
        const items = ranges.getCells().createEnumeration()
        while (items.hasMoreElements()) {
          const item = items.nextElement()
          const origin = item.getCellAddress()
          const point = ref => [
            ref.Flags & flags.SHEET_RELATIVE ? origin.Sheet + ref.RelativeSheet : ref.Sheet,
            ref.Flags & flags.COLUMN_RELATIVE ? origin.Column + ref.RelativeColumn : ref.Column,
            ref.Flags & flags.ROW_RELATIVE ? origin.Row + ref.RelativeRow : ref.Row,
          ]
          const broken = flags.SHEET_DELETED | flags.COLUMN_DELETED | flags.ROW_DELETED
          const refs = [], gaps = []
          for (const token of item.getTokens()) {
            const ref = token.Data
            if (ref === null || typeof ref !== 'object') continue
            if (Number.isInteger(ref.Index) && Number.isInteger(ref.Sheet)) {
              // Only direct absolute names have a context-independent target.
              const entry = namedRange(ref.Sheet, ref.Index)
              const values = entry?.getTokens()
              const target = values?.length === 1 ? values[0].Data : null
              const a = target?.Reference1 || target
              const b = target?.Reference2 || target
              const relative = flags.COLUMN_RELATIVE | flags.ROW_RELATIVE | flags.SHEET_RELATIVE
              if (typeof a?.Flags === 'number' && typeof b?.Flags === 'number' &&
                  !((a.Flags | b.Flags) & (broken | relative))) {
                refs.push([...point(a), ...point(b)])
              } else {
                gaps.push(entry ? entry.getName() : 'named_reference')
              }
              continue
            }
            const from = ref.Reference1 || ref
            const to = ref.Reference2 || ref
            if (typeof from.Flags !== 'number' || typeof to.Flags !== 'number') {
              gaps.push('named_or_external_reference')
            } else if ((from.Flags | to.Flags) & broken) {
              gaps.push('deleted_reference')
            } else {
              refs.push([...point(from), ...point(to)])
            }
          }
          if (/\b(?:INDIRECT|OFFSET|ANCHORARRAY)\s*\(|#REF!/i.test(item.getFormula())) gaps.push('dynamic_or_invalid')
          formulas.push({ address: [origin.Sheet, origin.Column, origin.Row], refs, gaps })
        }
      }
      return { sheets: names, formulas }
    }
    case 'calculate':
      doc.calculateAll()
      return true
    case 'values':
      return request.targets.map(t => {
        const c = cell(t.sheet, t.cell)
        return { value: c.getDataArray()[0][0], display: c.getString(), error: c.getError(), formula: c.getFormula() }
      })
    case 'scenario': {
      // Reset every input even when reading one of the results fails.
      const undo = []
      let result
      try {
        for (const input of request.inputs) {
          const c = cell(input.sheet, input.cell)
          const type = c.getType()
          if (type === api.table.CellContentType.FORMULA || c.getArrayFormula()) throw new Error('Expected an input cell.')
          const prior = type === api.table.CellContentType.VALUE ? c.getValue() : c.getString()
          undo.push(() => typeof prior === 'number' ? c.setValue(prior) : c.setString(prior))
          if (typeof input.value === 'number') c.setValue(input.value)
          else c.setString(input.value)
        }
        doc.calculateAll()
        result = request.targets.map(t => {
          const c = cell(t.sheet, t.cell)
          return { value: c.getDataArray()[0][0], display: c.getString(), error: c.getError() }
        })
      } finally {
        while (undo.length) undo.pop()()
        doc.calculateAll()
      }
      return result
    }
    default:
      throw new Error('Unknown document operation.')
  }
}
