// A small Word (.docx) writer: headings, paragraphs, images, three-line tables and a page-number footer. In-house, like
// the workbook reader, because the paper draft needs only this much and a library would add far more. Returns the
// parts of the package; the caller zips them. No link or outside reference is ever written, so opening a draft fetches nothing.

export interface DocxRun {
  text: string
  bold?: boolean
  italic?: boolean
}
export type DocxText = string | (string | DocxRun)[]

export type DocxBlock =
  | { kind: 'title' | 'heading' | 'subheading' | 'paragraph' | 'caption' | 'note'; text: DocxText; keepNext?: boolean; pageBreakBefore?: boolean }
  /** An unticked box followed by text. */
  | { kind: 'check'; text: DocxText }
  | { kind: 'image'; png: Uint8Array; widthMm: number; heightMm: number; alt: string }
  | { kind: 'table'; header: string[]; rows: { cells: string[]; level: 0 | 1 }[] }

export interface DocxInput {
  title: string
  createdAt: string
  /** Recorded as the application that wrote the file. */
  app: string
  blocks: DocxBlock[]
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

/** Escapes text and drops characters XML 1.0 cannot carry (control characters, lone surrogates). */
export function xmlText(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const run = (r: string | DocxRun) => {
  const o = typeof r === 'string' ? { text: r } : r
  const props = `${o.bold ? '<w:b/>' : ''}${o.italic ? '<w:i/>' : ''}`
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${xmlText(o.text.replace(/\s*[\r\n]+\s*/g, ' '))}</w:t></w:r>`
}
const runs = (t: DocxText) => (typeof t === 'string' ? [t] : t).map(run).join('')

const STYLE = { title: 'Title', heading: 'Heading1', subheading: 'Heading2', paragraph: 'BodyText', caption: 'Caption', note: 'TableNote', check: 'Checklist', image: 'Figure' } as const

const paragraph = (style: string, inner: string, extra = '') => `<w:p><w:pPr><w:pStyle w:val="${style}"/>${extra}</w:pPr>${inner}</w:p>`

// A4 with 25 mm margins, in twentieths of a point.
const TEXT_WIDTH = 9070
const TEXT_WIDTH_MM = 160
const EMU_PER_MM = 36000

function table(b: Extract<DocxBlock, { kind: 'table' }>): string {
  const cols = Math.max(b.header.length, ...b.rows.map((r) => r.cells.length))
  const first = Math.round(TEXT_WIDTH * (cols <= 3 ? 0.46 : cols <= 5 ? 0.34 : 0.26))
  const rest = Math.floor((TEXT_WIDTH - first) / Math.max(1, cols - 1))
  const widths = Array.from({ length: cols }, (_, i) => (cols === 1 ? TEXT_WIDTH : i === 0 ? first : rest))
  const edge = (side: string, size: number) => `<w:${side} w:val="single" w:sz="${size}" w:space="0" w:color="000000"/>`
  const cell = (text: string, i: number, o: { header?: boolean; last?: boolean; level?: number }) => {
    const borders = o.header ? edge('top', 8) + edge('bottom', 4) : o.last ? edge('bottom', 8) : ''
    return `<w:tc><w:tcPr><w:tcW w:w="${widths[i]}" w:type="dxa"/>${borders ? `<w:tcBorders>${borders}</w:tcBorders>` : ''}${o.header ? '<w:vAlign w:val="bottom"/>' : ''}</w:tcPr>` +
      `<w:p><w:pPr><w:pStyle w:val="TableText"/>${o.level ? '<w:ind w:left="227"/>' : ''}${i ? '<w:jc w:val="center"/>' : ''}</w:pPr>${run({ text, bold: o.header })}</w:p></w:tc>`
  }
  const fill = (cells: string[]) => Array.from({ length: cols }, (_, i) => cells[i] ?? '')
  const head = `<w:tr><w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>${fill(b.header).map((c, i) => cell(c, i, { header: true })).join('')}</w:tr>`
  const body = b.rows.map((r, n) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${fill(r.cells).map((c, i) => cell(c, i, { last: n === b.rows.length - 1, level: i === 0 ? r.level : 0 })).join('')}</w:tr>`).join('')
  return `<w:tbl><w:tblPr><w:tblW w:w="${TEXT_WIDTH}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="70" w:type="dxa"/><w:right w:w="70" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${head}${body}</w:tbl>`
}

function image(b: Extract<DocxBlock, { kind: 'image' }>, n: number): string {
  // Printed at its real size; a two-column figure is wider than the text and is scaled to fit.
  const k = Math.min(1, TEXT_WIDTH_MM / b.widthMm, 210 / b.heightMm)
  const cx = Math.round(b.widthMm * k * EMU_PER_MM)
  const cy = Math.round(b.heightMm * k * EMU_PER_MM)
  return paragraph(STYLE.image, `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Figure ${n}" descr="${xmlText(b.alt)}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${n}" name="image${n}.png" descr="${xmlText(b.alt)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`)
}

function styles(): string {
  const p = (id: string, name: string, ppr: string, rpr: string, based = 'Normal') => `<w:style w:type="paragraph" w:styleId="${id}"${id === 'BodyText' || id.startsWith('Heading') || id === 'Title' || id === 'Caption' ? '' : ' w:customStyle="1"'}><w:name w:val="${name}"/><w:basedOn w:val="${based}"/><w:qFormat/><w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`
  const size = (half: number) => `<w:sz w:val="${half}"/><w:szCs w:val="${half}"/>`
  return `${HEAD}<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="Times New Roman" w:cs="Times New Roman"/>${size(22)}<w:lang w:val="en-GB"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
    p('Title', 'Title', '<w:spacing w:after="240"/>', `<w:b/>${size(34)}`) +
    p('Heading1', 'heading 1', '<w:keepNext/><w:spacing w:before="320" w:after="120"/><w:outlineLvl w:val="0"/>', `<w:b/>${size(26)}`) +
    p('Heading2', 'heading 2', '<w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="1"/>', `<w:b/><w:i/>${size(22)}`) +
    p('BodyText', 'Body Text', '<w:spacing w:after="160" w:line="360" w:lineRule="auto"/>', '') +
    p('Caption', 'caption', '<w:spacing w:before="80" w:after="280" w:line="276" w:lineRule="auto"/>', size(20)) +
    p('TableText', 'Table Text', '<w:spacing w:before="30" w:after="30"/>', size(18)) +
    p('TableNote', 'Table Note', '<w:spacing w:before="80" w:after="240"/>', size(18)) +
    p('Checklist', 'Checklist', '<w:spacing w:after="120"/><w:ind w:left="397" w:hanging="397"/>', size(20)) +
    p('Figure', 'Figure', '<w:keepNext/><w:spacing w:before="240"/>', '') +
    p('Footer', 'footer', '<w:jc w:val="center"/>', size(18)) +
    `</w:styles>`
}

/** Every part of the package by path. */
export function buildDocx(input: DocxInput): Record<string, string | Uint8Array> {
  const media: Uint8Array[] = []
  const body = input.blocks.map((b) => {
    if (b.kind === 'image') {
      media.push(b.png)
      return image(b, media.length)
    }
    if (b.kind === 'table') return table(b)
    if (b.kind === 'check') return paragraph(STYLE.check, `${run('☐')}<w:r><w:tab/></w:r>${runs(b.text)}`, '<w:tabs><w:tab w:val="left" w:pos="397"/></w:tabs>')
    return paragraph(STYLE[b.kind], runs(b.text), `${b.keepNext ? '<w:keepNext/>' : ''}${b.pageBreakBefore ? '<w:pageBreakBefore/>' : ''}`)
  })
  const document = `${HEAD}<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body.join('')}<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1418" w:right="1418" w:bottom="1418" w:left="1418" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr></w:body></w:document>`
  const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`
  const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
  const CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
  const parts: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="${CT}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${CT}.styles+xml"/><Override PartName="/word/footer1.xml" ContentType="${CT}.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
    '_rels/.rels': `${HEAD}<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${R}/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    'docProps/core.xml': `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlText(input.title)}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${xmlText(input.createdAt)}</dcterms:created></cp:coreProperties>`,
    'docProps/app.xml': `${HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>${xmlText(input.app)}</Application></Properties>`,
    'word/document.xml': document,
    'word/styles.xml': styles(),
    'word/footer1.xml': `${HEAD}<w:ftr xmlns:w="${W}"><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`,
    'word/_rels/document.xml.rels': `${HEAD}<Relationships xmlns="${REL_NS}">${rel('rIdStyles', 'styles', 'styles.xml')}${rel('rIdFooter', 'footer', 'footer1.xml')}${media.map((_, i) => rel(`rIdImg${i + 1}`, 'image', `media/image${i + 1}.png`)).join('')}</Relationships>`
  }
  media.forEach((m, i) => (parts[`word/media/image${i + 1}.png`] = m))
  return parts
}
