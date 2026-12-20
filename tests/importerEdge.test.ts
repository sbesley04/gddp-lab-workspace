// Importer edge cases found in review: optional cell references, out-of-range styles, CSV delimiter and
// encoding detection, overflowing numbers and formulas without cached values. Synthetic data only.
import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { readWorkbook } from '@importer/ooxml'
import { decodeCsvBytes, readCsv, readCsvBytes } from '@importer/csv'
import { buildImportModel } from '@importer/model'
import { classifyValue } from '@core/values'

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

/** A one-sheet workbook from raw sheetData XML, with optional styles part. */
function xlsx(sheetData: string, stylesXml?: string): Uint8Array {
  const rels = [
    `<Relationship Id="rId1" Type="${RNS}/worksheet" Target="worksheets/sheet1.xml"/>`,
    stylesXml ? `<Relationship Id="rId2" Type="${RNS}/styles" Target="styles.xml"/>` : ''
  ].join('')
  const files: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(`<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${RNS}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`),
    'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${sheetData}</sheetData></worksheet>`)
  }
  if (stylesXml) files['xl/styles.xml'] = strToU8(stylesXml)
  return zipSync(files)
}

const inl = (t: string) => `<c t="inlineStr"><is><t>${t}</t></is></c>`
const mapping = { sheetName: 'Data', headerRow: 1, participantColumn: 1, eventColumn: null }

describe('XLSX cells and rows without an r attribute', () => {
  it('places cells by running row and column counters', () => {
    const wb = readWorkbook(
      xlsx(`<row>${inl('ID')}${inl('Score')}</row><row>${inl('DEMO-01')}<c><v>5</v></c></row><row r="5"><c r="B5"><v>7</v></c>${inl('extra')}</row>`)
    )
    const s = wb.sheets[0]
    expect(s.cells.get(1)?.get(2)?.value).toBe('Score')
    expect(s.cells.get(2)?.get(1)?.value).toBe('DEMO-01')
    expect(s.cells.get(2)?.get(2)).toMatchObject({ value: 5, address: 'B2' })
    expect(s.cells.get(5)?.get(2)?.value).toBe(7)
    expect(s.cells.get(5)?.get(3)).toMatchObject({ value: 'extra', address: 'C5' })
    expect(s.maxRow).toBe(5)
  })
})

describe('style index beyond cellXfs', () => {
  const styles = `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font/></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>`
  const data = `<row r="1"><c r="A1" t="inlineStr" s="9"><is><t>ID</t></is></c><c r="B1" t="inlineStr" s="42"><is><t>Score</t></is></c></row><row r="2"><c r="A2" t="inlineStr" s="7"><is><t>DEMO-01</t></is></c><c r="B2" s="99"><v>3</v></c></row>`

  it('falls back to the default style with a styles part', () => {
    const m = buildImportModel(readWorkbook(xlsx(data, styles)), mapping)
    expect(m.cells[1][0].value).toEqual({ k: 'number', v: 3, raw: '3' })
  })

  it('falls back to the default style with no styles part', () => {
    const m = buildImportModel(readWorkbook(xlsx(data)), mapping)
    expect(m.summary.dataRows).toBe(1)
  })
})

describe('formula cells without a cached value', () => {
  it('warns with the count and the column header, not the participant', () => {
    const wb = readWorkbook(
      xlsx(
        `<row r="1">${'<c r="A1" t="inlineStr"><is><t>ID</t></is></c><c r="B1" t="inlineStr"><is><t>Ratio</t></is></c>'}</row>` +
          `<row r="2"><c r="A2" t="inlineStr"><is><t>DEMO-01</t></is></c><c r="B2"><f>1/2</f></c></row>` +
          `<row r="3"><c r="A3" t="inlineStr"><is><t>DEMO-02</t></is></c><c r="B3"><f>1/4</f><v>0.25</v></c></row>`
      )
    )
    const m = buildImportModel(wb, mapping)
    const w = m.issues.find((i) => i.code === 'formula_no_cached_value')!
    expect(w.severity).toBe('warning')
    expect(w.count).toBe(1)
    expect(w.message).toContain('1 formula cell(s) in 1 column(s)')
    expect(w.message).toContain('"Ratio"')
    expect(w.message).not.toContain('DEMO-01')
    expect(m.cells[1][0].value.k).toBe('missing')
    expect(m.cells[1][1].value).toMatchObject({ k: 'number', v: 0.25 })
  })
})

describe('CSV delimiter detection', () => {
  it('reads a two-column semicolon file with a trailing newline', () => {
    const wb = readCsv('ID;Score\nDEMO-01;5\nDEMO-02;6\n')
    expect(wb.sheets[0].maxCol).toBe(2)
    expect(wb.sheets[0].cells.get(2)?.get(2)?.value).toBe('5')
    expect(wb.warnings).toEqual([])
  })

  it('gives no delimiter warning for a two-column comma file', () => {
    const wb = readCsv('ID,Score\nDEMO-01,5\nDEMO-02,6\n')
    expect(wb.sheets[0].maxCol).toBe(2)
    expect(wb.warnings).toEqual([])
  })

  it('gives no warning for a single-column file', () => {
    expect(readCsv('ID\nDEMO-01\nDEMO-02\n').warnings).toEqual([])
  })
})

describe('CSV encoding', () => {
  it('reads UTF-8 without a warning', () => {
    expect(decodeCsvBytes(strToU8('Unit\nµg/L\n'))).toEqual({ text: 'Unit\nµg/L\n', warning: null })
  })

  it('falls back to Windows-1252 and warns instead of producing U+FFFD', () => {
    // "Unit\nµg/m² °C\n" in cp1252: µ = 0xB5, ² = 0xB2, ° = 0xB0
    const bytes = new Uint8Array([...strToU8('Unit\n'), 0xb5, ...strToU8('g/m'), 0xb2, 0x20, 0xb0, ...strToU8('C\n')])
    const wb = readCsvBytes(bytes, 'synthetic')
    expect(wb.sheets[0].cells.get(2)?.get(1)?.value).toBe('µg/m² °C')
    expect(wb.warnings[0]).toMatch(/not valid UTF-8 and was read as Windows-1252/)
    const m = buildImportModel(wb, { sheetName: 'synthetic', headerRow: 1, participantColumn: 1, eventColumn: null }, 'csv')
    expect(m.issues.some((i) => i.code === 'workbook_warning' && /Windows-1252/.test(i.message))).toBe(true)
  })
})

describe('numeric text that overflows', () => {
  it('keeps "1e400" as text instead of Infinity', () => {
    expect(classifyValue('1e400')).toEqual({ k: 'text', raw: '1e400' })
    expect(classifyValue('-1e400')).toEqual({ k: 'text', raw: '-1e400' })
    expect(classifyValue('<1e400')).toEqual({ k: 'text', raw: '<1e400' })
    expect(classifyValue('1e300')).toMatchObject({ k: 'number', v: 1e300 })
  })
})

describe('importer edge cases found in review', () => {
  const c = (ref: string, inner: string, t = 'inlineStr') => `<c r="${ref}" t="${t}"><is><t>${inner}</t></is></c>`

  it('decodes OOXML _xHHHH_ escapes in strings', () => {
    const wb = readWorkbook(xlsx(`<row r="1">${c('A1', '4.2_x000D_')}${c('B1', 'a_x005F_x000D_b')}</row>`))
    const row = wb.sheets[0].cells.get(1)!
    expect(row.get(1)!.value).toBe('4.2\r')
    expect(row.get(2)!.value).toBe('a_x000D_b')
  })

  it('reads a whitespace-only numeric value as missing, not zero', () => {
    const wb = readWorkbook(xlsx(`<row r="1"><c r="A1"><v> </v></c></row>`))
    expect(wb.sheets[0].cells.get(1)!.get(1)!.value).toBeNull()
  })

  it('does not create columns for empty header strings beyond the data', () => {
    const wb = readWorkbook(
      xlsx(`<row r="1">${c('A1', 'ID')}${c('B1', 'V')}${c('F1', '')}</row><row r="2">${c('A2', 'DEMO-01')}<c r="B2"><v>3</v></c></row>`)
    )
    const m = buildImportModel(wb, mapping)
    expect(m.columns.map((col) => col.header)).toEqual(['ID', 'V'])
    expect(m.issues.some((i) => i.code === 'blank_headers')).toBe(false)
  })
})
