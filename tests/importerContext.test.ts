// Workbook context the importer must not lose or misread: identifiers padded by a number format, identifiers in
// merged cells, colour given only by rich-text runs, and grey "Text 1" fonts. Synthetic data only.
import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { readWorkbook } from '@importer/ooxml'
import { buildImportModel, isDefaultText, paddedDisplay } from '@importer/model'

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PNS = 'http://schemas.openxmlformats.org/package/2006/relationships'

const THEME = `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="t">
<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1>
<a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink>
<a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme></a:themeElements></a:theme>`

// Fonts: 0 default (Text 1), 1 red, 2 explicit black, 3 grey (Text 1, lighter 50%). cellXfs: 0 default, 1 "0000"
// number format, 2 red, 3 black, 4 grey.
const STYLES = `<?xml version="1.0"?><styleSheet xmlns="${NS}"><numFmts count="1"><numFmt numFmtId="164" formatCode="0000"/></numFmts>
<fonts count="4"><font><color theme="1"/></font><font><color rgb="FFFF0000"/></font><font><color rgb="FF000000"/></font><font><color theme="1" tint="0.499984740745262"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders>
<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0"/><xf numFmtId="0" fontId="3" fillId="0" borderId="0"/></cellXfs></styleSheet>`

const RED_RUN = (t: string) => `<r><rPr><color rgb="FFFF0000"/></rPr><t>${t}</t></r>`
const BLACK_RUN = (t: string) => `<r><rPr><color rgb="FF000000"/></rPr><t xml:space="preserve">${t}</t></r>`
// Shared strings: 0 "IL6" coloured red by its only run; 1 "TNF" plain; 2 "IL6 / TNF" in two colours; 3 a red value.
const SST = `<?xml version="1.0"?><sst xmlns="${NS}" count="4" uniqueCount="4"><si>${RED_RUN('IL6')}</si><si><t>TNF</t></si>
<si>${RED_RUN('IL6')}${BLACK_RUN(' / ')}${BLACK_RUN('TNF')}</si><si>${BLACK_RUN(' ')}${RED_RUN('QNS')}</si></sst>`

interface Sheet {
  name: string
  data: string
  extra?: string
}

function xlsx(sheets: Sheet[]): Uint8Array {
  const rels = sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${RNS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rS" Type="${RNS}/styles" Target="styles.xml"/><Relationship Id="rT" Type="${RNS}/theme" Target="theme/theme1.xml"/><Relationship Id="rSS" Type="${RNS}/sharedStrings" Target="sharedStrings.xml"/>`
  const files: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(`<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${RNS}"><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${PNS}">${rels}</Relationships>`),
    'xl/styles.xml': strToU8(STYLES),
    'xl/theme/theme1.xml': strToU8(THEME),
    'xl/sharedStrings.xml': strToU8(SST)
  }
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(`<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${s.data}</sheetData>${s.extra ?? ''}</worksheet>`)))
  return zipSync(files)
}

const str = (ref: string, t: string, s = 0) => `<c r="${ref}" t="inlineStr" s="${s}"><is><t>${t}</t></is></c>`
const num = (ref: string, v: number, s = 0) => `<c r="${ref}" s="${s}"><v>${v}</v></c>`
const sst = (ref: string, i: number, s = 0) => `<c r="${ref}" t="s" s="${s}"><v>${i}</v></c>`
const row = (r: number, ...cells: string[]) => `<row r="${r}">${cells.join('')}</row>`

// A legend whose "red" label is coloured only by its rich-text run (cell font is default black).
const LEGEND: Sheet = {
  name: 'Formatting Legend',
  data:
    row(1, str('A1', 'FORMAT')) +
    row(2, `<c r="A2" t="inlineStr"><is>${RED_RUN('Red')}</is></c>`, str('B2', 'Data acquired from Lab A')) +
    row(3, str('A3', 'Black', 3), str('B3', 'Data acquired from Lab B'))
}

describe('numeric participant IDs padded by a number format', () => {
  it('works out what Excel shows', () => {
    expect(paddedDisplay(12, '0000')).toBe('0012')
    expect(paddedDisplay(5, '"ID"000')).toBe('005')
    expect(paddedDisplay(1234, '0000')).toBeNull()
    expect(paddedDisplay(12, '0')).toBeNull()
    expect(paddedDisplay(12, '0.00')).toBeNull()
    expect(paddedDisplay(12, '#,##0')).toBeNull()
    expect(paddedDisplay(12.5, '0000')).toBeNull()
    expect(paddedDisplay(12, null)).toBeNull()
  })

  it('warns with the column and a count, and imports the stored number unchanged', () => {
    const wb = readWorkbook(xlsx([{ name: 'Data', data: row(1, str('A1', 'ID'), str('B1', 'Score')) + row(2, num('A2', 12, 1), num('B2', 1)) + row(3, num('A3', 345, 1), num('B3', 2)) + row(4, num('A4', 7), num('B4', 3)) + row(5, num('A5', 5678, 1), num('B5', 4)) }]))
    const m = buildImportModel(wb, { sheetName: 'Data', headerRow: 1, participantColumn: 1, eventColumn: null })
    expect(m.rows.map((r) => r.participantId)).toEqual(['12', '345', '7', '5678']) // never re-padded
    const w = m.issues.find((i) => i.code === 'id_number_format_padding')!
    expect(w.severity).toBe('warning')
    expect(w.count).toBe(2)
    expect(w.locations).toEqual(['A2', 'A3']) // cell addresses, not identifiers
    expect(w.message).toContain('Column A: 2 participant identifier(s)')
    expect(w.message).toContain('"0000"')
    expect(w.message).toContain('shows, for example, 0012 where the stored value 12 is imported')
    expect(w.message).not.toContain('345')
    expect(m.issues.some((i) => i.severity === 'error')).toBe(false)
  })
})

describe('participant IDs in merged cells', () => {
  const data = row(1, str('A1', 'ID'), str('B1', 'Visit'), str('C1', 'Score')) +
    row(2, str('A2', 'DEMO-01'), str('B2', 'Baseline'), num('C2', 1)) +
    row(3, str('B3', 'Month 6'), num('C3', 2)) +
    row(4, str('A4', 'DEMO-02'), str('B4', 'Baseline'), num('C4', 3)) +
    row(5, num('C5', 4))

  it('says the identifiers are in merged cells and does not fill them down', () => {
    const wb = readWorkbook(xlsx([{ name: 'Data', data, extra: '<mergeCells count="2"><mergeCell ref="A2:A3"/><mergeCell ref="B4:B5"/></mergeCells>' }]))
    expect(wb.sheets[0].merges.map((m) => m.ref)).toEqual(['A2:A3', 'B4:B5'])
    const m = buildImportModel(wb, { sheetName: 'Data', headerRow: 1, participantColumn: 1, eventColumn: 2 })
    const ids = m.issues.find((i) => i.code === 'missing_ids')!
    expect(ids.locations).toEqual(['A3', 'A5'])
    expect(ids.message).toContain('1 of them are inside merged cells (A2:A3)')
    expect(ids.message).toContain('Unmerge those cells in the source and fill the identifier down')
    const events = m.issues.find((i) => i.code === 'missing_events')!
    expect(events.message).toContain('merged cells (B4:B5)')
    expect(m.rows[1].participantId).toBe('') // never copied from the row above
  })

  it('keeps the plain message when no merged cell is involved', () => {
    const m = buildImportModel(readWorkbook(xlsx([{ name: 'Data', data }])), { sheetName: 'Data', headerRow: 1, participantColumn: 1, eventColumn: 2 })
    expect(m.issues.find((i) => i.code === 'missing_ids')!.message).not.toContain('merged')
  })
})

describe('colour given only by rich-text runs', () => {
  const wb = readWorkbook(
    xlsx([
      {
        name: 'Data',
        data:
          row(1, str('A1', 'ID'), sst('B1', 0), sst('C1', 1, 3), sst('D1', 2)) +
          row(2, str('A2', 'DEMO-01'), num('B2', 1), sst('C2', 3), num('D2', 1)) +
          row(3, str('A3', 'DEMO-02'), num('B3', 2), num('C3', 5), num('D3', 2))
      },
      LEGEND
    ])
  )
  const m = buildImportModel(wb, { sheetName: 'Data', headerRow: 1, participantColumn: 1, eventColumn: null })
  const col = (h: string) => m.columns.find((c) => c.header === h)!

  it('reads a legend label coloured by its runs', () => {
    expect(m.legend!.rules.find((r) => r.label === 'Red')).toMatchObject({ kind: 'source', source: 'Lab A', font: { color: { rgb: 'FFFF0000' } } })
  })

  it('attributes a header coloured by its runs', () => {
    expect(col('IL6').attribution).toMatchObject({ source: 'Lab A', mode: 'whole_column', status: 'legend_exact' })
    expect(col('IL6').headerFormat.font).toBe('#FF0000')
    expect(col('TNF').attribution).toMatchObject({ source: 'Lab B', status: 'legend_exact' })
  })

  it('keeps the multi-source handling when runs differ', () => {
    expect(col('IL6 / TNF').aliases.map((a) => [a.text, a.source])).toEqual([['IL6', 'Lab A'], ['TNF', 'Lab B']])
  })

  it('reads a value cell coloured by its runs', () => {
    const tnf = m.columns.findIndex((c) => c.header === 'TNF')
    expect(m.cells[tnf][0].fontKey).toBe('rgb:FF0000')
    expect(m.flags.find((f) => f.col === tnf && f.row === 0)).toMatchObject({ kind: 'cell_source', status: 'needs_review' })
  })
})

describe('cells in a column whose header is coloured only by its runs', () => {
  it('compares cells with the runs\' colour', () => {
    const wb = readWorkbook(
      xlsx([
        { name: 'Data', data: row(1, str('A1', 'ID'), sst('B1', 0)) + row(2, str('A2', 'DEMO-01'), num('B2', 1, 2)) + row(3, str('A3', 'DEMO-02'), sst('B3', 3)) + row(4, str('A4', 'DEMO-03'), num('B4', 3, 3)) },
        LEGEND
      ])
    )
    const m = buildImportModel(wb, { sheetName: 'Data', headerRow: 1, participantColumn: 1, eventColumn: null })
    expect(m.columns[1].attribution).toMatchObject({ source: 'Lab A', status: 'legend_exact' })
    // Red cells (cell font, or runs) agree with the red header; the black cell differs and is flagged.
    expect(m.flags.filter((f) => f.col === 1).map((f) => [f.row, f.kind, f.status])).toEqual([[2, 'cell_source', 'needs_review']])
  })
})

describe('grey "Text 1" fonts', () => {
  it('only the untinted theme text colour counts as default', () => {
    expect(isDefaultText({ theme: 1 })).toBe(true)
    expect(isDefaultText({ theme: 1, tint: 0 })).toBe(true)
    expect(isDefaultText({ theme: 1, tint: 0.5 })).toBe(false)
    expect(isDefaultText({ theme: 1, tint: -0.25 })).toBe(false)
    expect(isDefaultText(null)).toBe(true)
    expect(isDefaultText({ auto: true })).toBe(true)
    expect(isDefaultText({ indexed: 64 })).toBe(true)
  })

  it('flags grey cells and does not attribute a grey header to the legend black', () => {
    const wb = readWorkbook(
      xlsx([
        { name: 'Data', data: row(1, str('A1', 'ID'), str('B1', 'IL6', 3), str('C1', 'CRP', 4)) + row(2, str('A2', 'DEMO-01'), num('B2', 1, 4), num('C2', 1)) + row(3, str('A3', 'DEMO-02'), num('B3', 2), num('C3', 2)) },
        LEGEND
      ])
    )
    const m = buildImportModel(wb, { sheetName: 'Data', headerRow: 1, participantColumn: 1, eventColumn: null })
    expect(m.flags.find((f) => f.col === 1 && f.row === 0)).toMatchObject({ kind: 'unresolved_font', status: 'unresolved' })
    expect(m.columns[2].attribution).toMatchObject({ mode: 'unresolved', status: 'unresolved' })
  })
})
