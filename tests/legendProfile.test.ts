// Legend profiles: a project's formatting decisions saved as a file and applied to another project (synthetic data).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Project } from '../src/main/project'
import { commitImport, parseSource, previewMapping, validate } from '../src/main/importService'
import { decideFormat, formatGroups } from '../src/main/curation'
import { applyLegendProfile, exportLegendProfile, planProfileFor, readLegendProfile } from '../src/main/legendProfile'
import { buildSnapshot } from '../src/main/snapshot'
import { verifyIntegrity } from '../src/main/integrity'
import { LEGEND_PROFILE_SCHEMA, LegendProfileError, buildLegendProfile, parseLegendProfile, planLegendProfile, type ProfileGroup } from '../src/core/legendProfile'

const fixture = (n: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', n)))
const enc = (x: unknown) => new TextEncoder().encode(JSON.stringify(x))

function importFile(p: Project, name: string) {
  const src = parseSource(fixture(name), name)
  const sheet = src.wb.sheets[0].name
  const mp = previewMapping(p, src, sheet)
  const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
  return commitImport(p, src, model, { authorLabel: 'Test RA', carryOverFrom: null }).datasetVersionId
}

const group = (formatKey: string, kind: string, status: string, decision: ProfileGroup['decision'] = null, count = 3): ProfileGroup => ({ groupKey: `${formatKey}|${kind}|${status}`, formatKey, kind, status, count, decision })

describe('legend profile files', () => {
  it('saves only decisions in force, and holds no reasons or authors', () => {
    const p = buildLegendProfile('  Lab   template ', [group('fill:FFFF00', 'qc_sample', 'needs_review', { decision: 'confirm', asKind: 'qc_sample' }), group('fill:00FF00', 'unresolved_highlight', 'unresolved', { decision: 'reject' }), group('fill:0000FF', 'unresolved_highlight', 'unresolved')], '2026-12-24T00:00:00Z')
    expect(p.name).toBe('Lab template')
    expect(p.decisions).toEqual([
      { formatKey: 'fill:00FF00', kind: 'unresolved_highlight', status: 'unresolved', decision: 'reject' },
      { formatKey: 'fill:FFFF00', kind: 'qc_sample', status: 'needs_review', decision: 'confirm', asKind: 'qc_sample' }
    ])
    expect(() => buildLegendProfile('x', [group('fill:0000FF', 'qc_sample', 'unresolved')], '')).toThrow(LegendProfileError)
    expect(() => buildLegendProfile('  ', [], '')).toThrow(/name/)
  })

  it('refuses files that are not profiles or that ask for something a curator could not record', () => {
    const ok = { schema: LEGEND_PROFILE_SCHEMA, name: 'Lab', decisions: [{ formatKey: 'fill:FFFF00', kind: 'qc_sample', status: 'needs_review', decision: 'confirm', asKind: 'qc_both' }] }
    expect(parseLegendProfile(JSON.stringify(ok)).decisions).toHaveLength(1)
    const bad = (patch: Record<string, unknown>) => () => parseLegendProfile(JSON.stringify({ ...ok, decisions: [{ ...ok.decisions[0], ...patch }] }))
    expect(() => parseLegendProfile('not json')).toThrow(/JSON/)
    expect(() => parseLegendProfile(JSON.stringify({ ...ok, schema: 'other/1' }))).toThrow(/schema/)
    expect(bad({ asKind: 'curator_exclusion' })).toThrow(/QC category/)
    expect(bad({ decision: 'reset' })).toThrow(/confirm/)
    expect(bad({ decision: 'reject', asKind: 'qc_sample' })).toThrow(/QC category/)
    expect(bad({ formatKey: 'value:1' })).toThrow(/format key/)
    expect(() => parseLegendProfile(JSON.stringify({ ...ok, decisions: [ok.decisions[0], ok.decisions[0]] }))).toThrow(/repeats/)
    expect(() => readLegendProfile(new Uint8Array([0xff, 0xfe, 0x00]))).toThrow(/UTF-8/)
  })

  it('decides only exact matches with no decision yet, and never unresolved font colours', () => {
    const profile = parseLegendProfile(JSON.stringify({ schema: LEGEND_PROFILE_SCHEMA, name: 'Lab', decisions: [
      { formatKey: 'fill:FFFF00', kind: 'qc_sample', status: 'needs_review', decision: 'confirm', asKind: 'qc_sample' },
      { formatKey: 'fill:00FF00', kind: 'unresolved_highlight', status: 'unresolved', decision: 'reject' },
      { formatKey: 'fill:FF0000', kind: 'qc_target', status: 'legend_exact', decision: 'reject' },
      { formatKey: 'font:FF0000', kind: 'unresolved_font', status: 'unresolved', decision: 'reject' },
      { formatKey: 'fill:CCCCCC', kind: 'qc_sample', status: 'needs_review', decision: 'reject' }
    ] }))
    const plan = planLegendProfile(profile, [
      group('fill:FFFF00', 'qc_sample', 'needs_review'),
      group('fill:00FF00', 'unresolved_highlight', 'unresolved', { decision: 'confirm', asKind: 'qc_target' }),
      group('fill:FF0000', 'qc_target', 'legend_exact', { decision: 'reject' }),
      group('font:FF0000', 'unresolved_font', 'unresolved'),
      // Same colour, read differently by this workbook's legend: not matched.
      group('fill:CCCCCC', 'qc_target', 'needs_review'),
      group('fill:ABCDEF', 'unresolved_highlight', 'unresolved')
    ])
    expect(plan.items.map((i) => i.outcome)).toEqual(['apply', 'kept', 'same', 'absent', 'absent'])
    expect(plan.counts).toEqual({ apply: 1, kept: 1, same: 1, absent: 2 })
    expect(plan.undecided).toBe(2)
  })
})

describe('applying a legend profile to another project', () => {
  let root: string
  let a: Project
  let b: Project
  let va: string
  let vb: string
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'bari-legend-profile-'))
    a = Project.create(join(root, 'a'), 'A')
    b = Project.create(join(root, 'b'), 'B')
    va = importFile(a, 'demo_workbook.xlsx')
    vb = importFile(b, 'demo_workbook.xlsx')
  })
  afterAll(() => {
    a.close()
    b.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('records the decisions once, chained and audited, and the snapshot reflects them', () => {
    const decidable = formatGroups(a, va, a.metadataVersion()).filter((g) => g.kind !== 'unresolved_font' && g.kind !== 'cell_source')
    expect(decidable.length).toBeGreaterThan(0)
    const g = decidable.find((x) => x.status === 'needs_review') ?? decidable[0]
    decideFormat(a, { datasetVersionId: va, groupKey: g.groupKey, decision: 'confirm', asKind: 'qc_target', author: 'Curator', reason: 'Checked (synthetic)' })

    let text = ''
    const out = exportLegendProfile(a, va, 'Synthetic lab', 'Curator', (t) => { text = t })
    expect(out.decisions).toBe(1)
    expect(text).not.toMatch(/DEMO-|Checked|Curator/)

    const parsed = readLegendProfile(new TextEncoder().encode(text))
    const plan = planProfileFor(b, vb, parsed)
    expect(plan.counts.apply).toBe(1)
    const result = applyLegendProfile(b, vb, parsed, 'Other RA')
    expect(result.decisions).toBe(1)

    const after = formatGroups(b, vb, b.metadataVersion()).find((x) => x.groupKey === g.groupKey)!
    expect(after.decision).toMatchObject({ decision: 'confirm', asKind: 'qc_target', author: 'Other RA' })
    expect(after.decision!.reason).toMatch(/^From legend profile "Synthetic lab" \(file SHA-256 [0-9a-f]{12}\)$/)
    const snapA = buildSnapshot(a, va)
    const snapB = buildSnapshot(b, vb)
    expect(snapB.flags.map((f) => [f.row, f.variable, f.category])).toEqual(snapA.flags.map((f) => [f.row, f.variable, f.category]))

    // A second apply changes nothing: the decision is already in force.
    expect(applyLegendProfile(b, vb, parsed, 'Other RA').decisions).toBe(0)
    expect(b.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action = 'format.apply_profile'")).toHaveLength(2)
    expect(verifyIntegrity(b.db).ok).toBe(true)
  })

  it('keeps a curator decision that differs from the profile', () => {
    const g = formatGroups(b, vb, b.metadataVersion()).find((x) => x.decision)!
    decideFormat(b, { datasetVersionId: vb, groupKey: g.groupKey, decision: 'reject', author: 'Curator', reason: 'Not QC here (synthetic)' })
    const profile = readLegendProfile(enc({ schema: LEGEND_PROFILE_SCHEMA, name: 'Other', decisions: [{ formatKey: g.formatKey, kind: g.kind, status: g.status, decision: 'confirm', asKind: 'qc_sample' }] }))
    expect(applyLegendProfile(b, vb, profile, null)).toEqual({ decisions: 0, kept: 1 })
    expect(formatGroups(b, vb, b.metadataVersion()).find((x) => x.groupKey === g.groupKey)!.decision).toMatchObject({ decision: 'reject' })
  })
})
