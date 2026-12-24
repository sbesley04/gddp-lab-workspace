// Methods and results text for one analysis. The statistics panel copies it and the paper uses it, so the numbers and
// the wording are the same in both. Text states what was computed; it never calls a result significant.

import type { Correlation } from './analysis'
import type { DistributionAnalysis, ScatterAnalysis } from './analysisRun'
import { ciText, decimalsFor, listText, num, pText } from './reportFormat'

// ---------------------------------------------------------------- tables (raw values, for a spreadsheet)

const cell = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v))

export function distributionTable(res: DistributionAnalysis): string[][] {
  const rows: string[][] = [['Group', 'n', 'Mean', 'SD', 'SE', '95% CI mean (lower)', '95% CI mean (upper)', 'Median', 'Q1', 'Q3', '95% CI median (lower)', '95% CI median (upper)', 'Geometric mean', 'CV %', 'Skewness', 'Excess kurtosis', 'Shapiro–Wilk W', 'Shapiro–Wilk p', 'Censored (left out)', 'Measured (numeric + censored)']]
  for (const g of res.groups) {
    const d = g.d
    rows.push([g.label, String(d.n), ...[d.mean, d.sd, d.se, d.meanCi?.lower, d.meanCi?.upper, d.median, d.q1, d.q3, d.medianCi?.lower, d.medianCi?.upper, d.geoMean, d.cv, d.skewness, d.kurtosis, d.shapiro?.w, d.shapiro?.p].map(cell), String(g.censoring.censored), String(g.censoring.numeric + g.censoring.censored)])
  }
  if (res.two?.t) rows.push([], ["Welch's t", 'difference', String(res.two.t.diff), 'CI', String(res.two.t.ci.lower), String(res.two.t.ci.upper), 't', String(res.two.t.t), 'df', String(res.two.t.df), 'p', String(res.two.t.p)])
  if (res.two?.mw) rows.push(['Mann–Whitney', 'W', String(res.two.mw.w), 'p', String(res.two.mw.p), 'rank-biserial r', String(res.two.mw.rankBiserial), 'Hodges–Lehmann', String(res.two.mw.hodgesLehmann)])
  if (res.two?.g) rows.push(["Hedges' g", String(res.two.g.g), 'CI', String(res.two.g.ci.lower), String(res.two.g.ci.upper)])
  if (res.many) {
    const m = res.many
    if (m.welch) rows.push([], ['Welch ANOVA', 'F', String(m.welch.f), 'df1', String(m.welch.df1), 'df2', String(m.welch.df2), 'p', String(m.welch.p)])
    if (m.bf) rows.push(['Brown–Forsythe (equal variances)', 'F', String(m.bf.f), 'df1', String(m.bf.df1), 'df2', String(m.bf.df2), 'p', String(m.bf.p)])
    if (m.classic) rows.push(['One-way ANOVA', 'F', String(m.classic.f), 'df1', String(m.classic.df1), 'df2', String(m.classic.df2), 'p', String(m.classic.p), 'eta²', String(m.classic.etaSquared)])
    if (m.kw) rows.push(['Kruskal–Wallis', 'H', String(m.kw.h), 'df', String(m.kw.df), 'p', String(m.kw.p), 'epsilon²', String(m.kw.epsilonSquared)])
    m.pairs.forEach((p, i) => rows.push([`${p.a} vs ${p.b}`, 'diff', cell(p.t?.diff), 'Welch p', cell(p.t?.p), 'Holm', String(m.holmT[i]), 'MW p', cell(p.mw?.p), 'Holm', String(m.holmMw[i])]))
  }
  return rows
}

export function scatterTable(res: ScatterAnalysis): string[][] {
  const rows: string[][] = [['Statistic', 'Estimate', 'CI lower', 'CI upper', 'Statistic value', 'df', 'p']]
  const corr = (name: string, c: Correlation | null) => {
    if (c) rows.push([name, String(c.estimate), cell(c.ci?.lower), cell(c.ci?.upper), String(c.statistic), cell(c.df), String(c.p)])
  }
  corr("Pearson's r", res.pearson)
  corr("Spearman's rho", res.spearman)
  corr("Kendall's tau-b", res.kendall)
  const fit = res.fit
  if (fit) {
    rows.push(['Intercept', String(fit.intercept.estimate), String(fit.intercept.ci.lower), String(fit.intercept.ci.upper), String(fit.intercept.t), String(fit.df2), String(fit.intercept.p)])
    rows.push(['Slope', String(fit.slope.estimate), String(fit.slope.ci.lower), String(fit.slope.ci.upper), String(fit.slope.t), String(fit.df2), String(fit.slope.p)])
    rows.push(['R²', String(fit.r2)], ['Adjusted R²', String(fit.adjR2)], ['Residual SE', String(fit.sigma)], ['F', String(fit.f), '', '', '', `1, ${fit.df2}`, String(fit.p)])
  }
  return rows
}

// ---------------------------------------------------------------- results

/** Decimals shared by every number on the scale of the measure. */
export function measureDecimals(res: DistributionAnalysis): number {
  const sds = res.groups.map((g) => g.d.sd).filter((s): s is number => s !== null && s > 0)
  return decimalsFor(sds.length ? Math.min(...sds) : null)
}

export function groupSummaryText(res: DistributionAnalysis): string {
  const d = measureDecimals(res)
  return res.groups
    .map((g) => {
      const who = res.groups.length > 1 || g.label !== 'All selected' ? `${g.label}: ` : ''
      if (!g.d.n) return `${who}no usable value`
      return `${who}n = ${g.d.n}, mean ${num(g.d.mean, d)} (SD ${num(g.d.sd, d)}), median ${num(g.d.median, d)} (IQR ${num(g.d.q1, d)} to ${num(g.d.q3, d)})`
    })
    .join('; ')
}

/** The tests only, as sentences; empty when nothing was tested. */
export function distributionTestText(res: DistributionAnalysis): string[] {
  if (res.blocked) return []
  const d = measureDecimals(res)
  const out: string[] = []
  if (res.two) {
    const { t, g, mw, a, b } = res.two
    if (t) out.push(`Welch's t-test: mean difference (${a} − ${b}) ${num(t.diff, d)}, ${ciText(t.ci, d)}, t(${num(t.df, 1)}) = ${num(t.t)}, ${pText(t.p)}${g ? `; Hedges' g = ${num(g.g)}, ${ciText(g.ci)}` : ''}.`)
    if (mw) out.push(`Mann–Whitney test: W = ${num(mw.w, Number.isInteger(mw.w) ? 0 : 1)}, ${pText(mw.p)}, rank-biserial r = ${num(mw.rankBiserial)}.`)
  }
  if (res.many) {
    const { welch, kw, pairs, holmT } = res.many
    if (welch) out.push(`Welch's ANOVA: F(${num(welch.df1, 0)}, ${num(welch.df2, 1)}) = ${num(welch.f)}, ${pText(welch.p)}.`)
    if (kw) out.push(`Kruskal–Wallis test: H(${kw.df}) = ${num(kw.h)}, ${pText(kw.p)}, ε² = ${num(kw.epsilonSquared)}.`)
    const shown = pairs.map((p, i) => ({ p, holm: holmT[i] })).filter((x) => x.p.t)
    // Every pair or none: listing only some would select the comparisons a reader sees.
    if (shown.length && shown.length <= 6) out.push(`Pairwise Welch's t-tests (Holm-adjusted): ${shown.map(({ p, holm }) => `${p.a} − ${p.b} ${num(p.t!.diff, d)}, ${pText(holm)}`).join('; ')}.`)
    else if (shown.length) out.push(`All ${shown.length} pairwise comparisons, Holm-adjusted, are in the statistics table.`)
  }
  return out
}

export function scatterTestText(res: ScatterAnalysis): string[] {
  if (res.blocked) return []
  const out: string[] = []
  const { pearson, spearman, kendall, fit } = res
  const cors = [
    pearson && `Pearson's r(${pearson.df}) = ${num(pearson.estimate)}, ${ciText(pearson.ci)}, ${pText(pearson.p)}${logOf(res) ? ` (${logOf(res)})` : ''}`,
    spearman && `Spearman's ρ = ${num(spearman.estimate)}, ${ciText(spearman.ci)}, ${pText(spearman.p)}`,
    kendall && `Kendall's τ-b = ${num(kendall.estimate)}, ${pText(kendall.p)}`
  ].filter((x): x is string => !!x)
  if (cors.length) out.push(`${cors.join('; ')}.`)
  if (fit) {
    const d = decimalsFor(fit.slope.se)
    out.push(`Least-squares fit${logOf(res) ? ` (${logOf(res)})` : ''}: slope ${num(fit.slope.estimate, d)}, ${ciText(fit.slope.ci, d)}, t(${fit.df2}) = ${num(fit.slope.t)}, ${pText(fit.slope.p)}, R² = ${num(fit.r2)}.`)
  }
  return out
}

/** Pearson's r and the fit use log10 values on log axes; null when both axes are linear. */
export function logOf(res: ScatterAnalysis): string | null {
  const { transformX, transformY } = res.fi.info
  return transformX && transformY ? 'log10 of both measures' : transformX ? 'log10 of the x measure' : transformY ? 'log10 of the y measure' : null
}

export const distributionResultText = (res: DistributionAnalysis) => [`${groupSummaryText(res)}.`, ...distributionTestText(res)].join(' ')
export const scatterResultText = (res: ScatterAnalysis) => [...scatterTestText(res), `n = ${res.fi.xs.length} complete pairs.`].join(' ')

// ---------------------------------------------------------------- methods

export type MethodKey = 'describe' | 'normality' | 'two' | 'many' | 'correlation' | 'regression' | 'logAxis' | 'correlationMatrix' | 'heatmap' | 'pca' | 'table'

/** One statement per method, so a paper with several figures says each once. */
export const METHOD_TEXT: Record<MethodKey, string> = {
  describe: 'Continuous variables are summarised as mean (SD) and median (interquartile range); quartiles use linear interpolation (Hyndman–Fan type 7).',
  normality: 'Normality was assessed with the Shapiro–Wilk test.',
  two: "Two groups were compared with Welch's t-test (mean difference with 95% CI; effect size Hedges' g with 95% CI) and the Wilcoxon–Mann–Whitney test (exact for n < 50 per group without ties, otherwise a normal approximation with continuity correction; effect size rank-biserial correlation; Hodges–Lehmann location shift).",
  many: "Three or more groups were compared with Welch's heteroscedastic one-way ANOVA, classic one-way ANOVA (η²) and the Kruskal–Wallis test (ε²), with the Brown–Forsythe test for equal variances. Pairwise comparisons used Welch's t-test and the Mann–Whitney test with Holm adjustment.",
  correlation: "Associations between two measures were described with Pearson's r (t test; 95% CI by Fisher's z transformation), Spearman's ρ (t approximation; 95% CI by Fisher's z with the Bonett–Wright standard error) and Kendall's τ-b (tie-corrected normal approximation).",
  regression: "Simple linear regression was fitted by ordinary least squares, with 95% CIs from the t distribution. Residual normality was assessed with the Shapiro–Wilk test and influence with Cook's distance (threshold 4/n).",
  logAxis: "Where an axis is logarithmic, Pearson's r and the regression use the log10 values of that measure.",
  correlationMatrix: 'Correlation matrices use pairwise complete observations and report coefficients only; no p-values were computed for them.',
  heatmap: 'Heatmaps show z-scores computed per measure over the values shown.',
  pca: 'Principal component analysis used standardised variables and complete cases only.',
  table: 'Categorical variables are given as counts with percentages of the participants with a recorded value.'
}

export interface PanelMethodsInput {
  names: string[]
  provenance: string
  scope: string
  qcPolicy: string
  censoring: string[]
}

const CI_TEXT = '95% confidence intervals use the t distribution for means, the log-scale t interval for geometric means, and the distribution-free order-statistic method for medians.'

/** Methods paragraph for a single analysis, as copied from the statistics panel. */
export function distributionMethodsText(res: DistributionAnalysis, m: PanelMethodsInput): string {
  return [
    `Exploratory analyses of ${listText(m.names)} were performed in ${m.provenance}.`,
    METHOD_TEXT.describe, CI_TEXT, METHOD_TEXT.normality,
    ...(res.two ? [METHOD_TEXT.two] : []),
    ...(res.many ? [METHOD_TEXT.many] : []),
    `All tests were two-sided. The analysis used ${m.scope}; each participant contributed one observation. Missing, censored, non-numeric and QC-excluded observations were excluded (QC policy: ${m.qcPolicy}); n is reported per group.`,
    ...m.censoring,
    'Results are exploratory and unadjusted for the number of analyses performed.'
  ].join(' ')
}

export function scatterMethodsText(res: ScatterAnalysis, m: PanelMethodsInput): string {
  return [
    `Exploratory associations between ${listText(m.names)} were examined in ${m.provenance}.`,
    METHOD_TEXT.correlation, METHOD_TEXT.regression,
    ...(logOf(res) ? [`Pearson's r and the regression use ${logOf(res)}, matching the log axes.`] : []),
    `All tests were two-sided. The analysis used ${m.scope}; each participant contributed one observation, and only observations with numeric values for both measures were analysed (n = ${res.fi.xs.length}). Missing, censored, non-numeric and QC-excluded observations were excluded (QC policy: ${m.qcPolicy}).`,
    ...m.censoring,
    'Results are exploratory and unadjusted for multiple analyses.'
  ].join(' ')
}
