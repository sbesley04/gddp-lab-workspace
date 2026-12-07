// CSV import: values only. Formatting, comments and workbook metadata do not exist in CSV.
import Papa from 'papaparse'
import type { XCell, XSheet, XWorkbook } from './ooxml'
import { columnLetter } from '@core/hash'

export function readCsv(text: string, name = 'CSV data'): XWorkbook {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const { delimiter, warning } = detectDelimiter(clean)
  const parsed = Papa.parse<string[]>(clean, { skipEmptyLines: false, delimiter })
  const warnings = parsed.errors.slice(0, 20).map((e) => `CSV row ${(e.row ?? 0) + 1}: ${e.message}`)
  if (warning) warnings.unshift(warning)
  const cells = new Map<number, Map<number, XCell>>()
  let maxRow = 0
  let maxCol = 0
  parsed.data.forEach((row, ri) => {
    const r = ri + 1
    const map = new Map<number, XCell>()
    row.forEach((v, ci) => {
      const c = ci + 1
      // Everything in CSV is text; numeric-looking text is classified later with its raw text kept.
      map.set(c, { r, c, address: `${columnLetter(c)}${r}`, type: 'str', value: v === '' ? null : v, formula: null, rich: null, style: 0 })
      if (v !== '' && v !== undefined) {
        maxRow = Math.max(maxRow, r)
        maxCol = Math.max(maxCol, c)
      }
    })
    cells.set(r, map)
  })
  const sheet: XSheet = { name, state: 'visible', cells, maxRow, maxCol, comments: [], merges: [] }
  return {
    sheets: [sheet],
    styles: [{ font: { bold: false, italic: false, color: null }, fill: { pattern: null, fg: null }, border: { left: null, right: null, top: null, bottom: null }, numFmtId: 0, numFmtCode: null, isDateFormat: false }],
    theme: null,
    formulaCells: 0,
    warnings
  }
}

/**
 * Guess the delimiter on the text without trailing empty lines: Papa's guess counts the empty last line
 * as a row with one field, which skews it (a two-column semicolon file was read as comma-separated).
 * A file with no delimiter candidate at all is a single column and needs no warning.
 */
function detectDelimiter(text: string): { delimiter: string; warning: string | null } {
  const trimmed = text.replace(/[\r\n]+\s*$/, '')
  const guess = Papa.parse<string[]>(trimmed, { skipEmptyLines: false, preview: 200 })
  const undetectable = guess.errors.some((e) => e.code === 'UndetectableDelimiter')
  if (!undetectable && guess.meta.delimiter) return { delimiter: guess.meta.delimiter, warning: null }
  const ambiguous = /[,;\t|]/.test(trimmed)
  return { delimiter: ',', warning: ambiguous ? 'CSV delimiter could not be detected; the file was read as comma-separated.' : null }
}

/**
 * Decode CSV bytes as UTF-8; if they are not valid UTF-8 (e.g. µ, ², ° saved by Excel on Windows), read
 * them as Windows-1252 instead of silently replacing those characters, and say so.
 */
export function decodeCsvBytes(bytes: Uint8Array): { text: string; warning: string | null } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), warning: null }
  } catch {
    return {
      text: new TextDecoder('windows-1252').decode(bytes),
      warning: 'The file is not valid UTF-8 and was read as Windows-1252. Check that special characters (such as µ, ² or °) look right.'
    }
  }
}

/** Read CSV bytes: decode (UTF-8, falling back to Windows-1252 with a warning), then parse. */
export function readCsvBytes(bytes: Uint8Array, name = 'CSV data'): XWorkbook {
  const { text, warning } = decodeCsvBytes(bytes)
  const wb = readCsv(text, name)
  if (warning) wb.warnings.unshift(warning)
  return wb
}
