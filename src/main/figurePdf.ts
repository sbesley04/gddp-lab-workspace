// Turns a figure into a one-page vector PDF with Chromium's own printing, in a hidden window that runs no script.
// The page is served from memory by the app:// protocol, so nothing is written to disk and nothing is fetched.
import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'

const pages = new Map<string, string>()

/** Nothing may load or run on a print page: it is one inline drawing. */
export const PRINT_CSP = "default-src 'none'; style-src 'unsafe-inline'"
/** The page for a print address, or null. Each address is a random token that exists only while its figure prints. */
export const printPage = (token: string): string | null => pages.get(token) ?? null

export async function svgToPdf(svg: string, size: { width: number; height: number }): Promise<Uint8Array> {
  const token = randomUUID()
  pages.set(token, `<!doctype html><html><head><meta charset="utf-8"><title>Figure</title><style>@page{margin:0}html,body{margin:0;padding:0}svg{display:block}</style></head><body>${svg}</body></html>`)
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, webSecurity: true, devTools: false } })
  try {
    await win.loadURL(`app://print/${token}`)
    // A hair taller than the drawing, so rounding never pushes an empty second page.
    return await win.webContents.printToPDF({ printBackground: true, margins: { top: 0, bottom: 0, left: 0, right: 0 }, pageSize: { width: size.width / 25.4, height: size.height / 25.4 + 0.01 }, pageRanges: '1' })
  } finally {
    pages.delete(token)
    win.destroy()
  }
}
