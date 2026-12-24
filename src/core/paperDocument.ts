// The Word draft of a paper: which text goes where. Gaps only the researcher can fill are written in square brackets.

import type { DocxBlock } from './docx'
import type { PaperText } from './paper'
import { summaryTableRows } from './summaryTable'

export interface DrawnFigure {
  png: Uint8Array
  widthMm: number
  heightMm: number
}

export function paperBlocks(title: string, text: PaperText, images: Map<string, DrawnFigure>): DocxBlock[] {
  const b: DocxBlock[] = [
    { kind: 'title', text: title || '[Title]' },
    { kind: 'note', text: [{ text: 'Working draft. Text in square brackets needs your input. Numbers, legends and the table come from the saved views; if a view changes, export again.', italic: true }] },
    { kind: 'heading', text: 'Methods' },
    { kind: 'subheading', text: 'Participants' },
    { kind: 'paragraph', text: '[Describe recruitment, eligibility, visits, sample collection, consent and ethics approval.]' }
  ]
  if (text.measures.length) {
    b.push({ kind: 'subheading', text: 'Measures' })
    b.push({ kind: 'paragraph', text: text.measures.join(' ') })
  }
  if (text.methods.length) {
    b.push({ kind: 'subheading', text: 'Statistical analysis' })
    for (const m of text.methods) b.push({ kind: 'paragraph', text: m })
  }
  b.push({ kind: 'heading', text: 'Results' })
  if (text.table && !text.table.summary.problem) b.push({ kind: 'paragraph', text: `Participant characteristics are in Table ${text.table.number}.` })
  for (const r of text.results) b.push({ kind: 'paragraph', text: r })
  if (!text.results.length) b.push({ kind: 'paragraph', text: '[Describe what the figures show.]' })
  if (text.table && !text.table.summary.problem) {
    const t = text.table.summary
    const [header] = summaryTableRows(t)
    b.push({ kind: 'caption', keepNext: true, text: [{ text: `Table ${text.table.number}. ${t.title}.`, bold: true }] })
    b.push({ kind: 'table', header, rows: t.rows.map((r) => ({ cells: [r.label, ...r.cells], level: r.level })) })
    b.push({ kind: 'note', text: t.notes.join(' ') })
  }
  b.push({ kind: 'heading', text: 'Figures' })
  for (const f of text.figures) {
    const img = images.get(f.id)
    if (img) b.push({ kind: 'image', ...img, alt: `Figure ${f.number}. ${f.title}` })
    b.push({ kind: 'caption', text: [{ text: `Figure ${f.number}. ${/[.!?]$/.test(f.title) ? f.title : `${f.title}.`}`, bold: true }, ` ${f.legend}`] })
  }
  b.push({ kind: 'heading', text: 'Data and code availability' })
  b.push({ kind: 'paragraph', text: text.availability })
  if (text.checks.length) {
    b.push({ kind: 'heading', text: 'Before you submit (delete this page)', pageBreakBefore: true })
    for (const c of text.checks) b.push({ kind: 'check', text: [{ text: `${c.title}. `, bold: true }, c.detail] })
  }
  return b
}
