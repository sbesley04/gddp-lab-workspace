// Python building blocks for the board notebook export. Each chart's cell is assembled from these so that it is
// self-contained: pasted on its own into any notebook it runs once DATA_DIR points at the exported folder.
// Everything here mirrors a function in src/core (named in each docstring); tests/boardNotebookPython.test.ts runs the
// generated code and compares what it draws with the app's numbers.
import { MISSING_GROUP, QC_EXCLUDED_GROUP } from './chartData'

/** A Python literal for a JSON-like value. JSON string escapes are valid Python string escapes. */
export function py(v: unknown): string {
  if (v === null || v === undefined) return 'None'
  if (typeof v === 'boolean') return v ? 'True' : 'False'
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'float("nan")'
    if (!Number.isFinite(v)) return v > 0 ? 'float("inf")' : 'float("-inf")'
    return String(v)
  }
  if (typeof v === 'string') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(py).join(', ')}]`
  if (typeof v === 'object') return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${JSON.stringify(k)}: ${py(x)}`).join(', ')}}`
  throw new Error(`No Python literal for ${typeof v}`)
}

/** One comment line: no line breaks, so text from the workbook can never end the comment and become code. */
export function comment(text: string): string {
  return `# ${text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()}`
}

export const IMPORTS = `from pathlib import Path
import re

import numpy as np
import pandas as pd
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D`

/** Reading the CSV and the app's value rules (src/core/selection.ts getObservation, isUsable). */
export const VALUES = String.raw`
def _qc(key):
    return df[key + "__qc"].map(lambda s: set(s.split(";")) if s else set())


def usable(key):
    """Usable numbers, as in the app: a number that the QC policy does not exclude. Everything else is NaN, never 0:
    missing values, censored values such as "<0.5" (never replaced by their bound), text codes and QC-excluded values."""
    excluded = _qc(key).map(lambda c: bool(c & QC_EXCLUDE))
    keep = (df[key + "__kind"] == "number") & ~excluded
    return pd.to_numeric(df[key].where(keep), errors="coerce")


def flagged(key):
    """Values kept under the QC policy that carry a QC flag (drawn as triangles)."""
    return _qc(key).map(lambda c: bool(c - {"unresolved_highlight"}))


def unresolved(key):
    """Values whose cell formatting the app could not interpret (drawn as open diamonds)."""
    return _qc(key).map(lambda c: "unresolved_highlight" in c)
`

/** Category labels and colours (src/core/chartData.ts categoryLabel, orderedCategories; chartOptions categoryColors). */
export const CATEGORIES = String.raw`
MISSING_GROUP = "${MISSING_GROUP}"
QC_EXCLUDED_GROUP = "${QC_EXCLUDED_GROUP}"
SPECIAL_GROUPS = {MISSING_GROUP, QC_EXCLUDED_GROUP}  # a real category may start with a bracket too, such as "(placebo)"


def category(key):
    """Category label as the app shows it: the source text, trimmed. Missing and QC-excluded values get their own labels."""
    kind = df[key + "__kind"]
    raw = df[key + "__raw"].str.replace(r"^'(?=[=+\-@\t\r])", "", regex=True).str.strip()
    excluded = _qc(key).map(lambda c: bool(c & QC_EXCLUDE)) & (kind != "missing")
    return raw.mask(kind == "missing", MISSING_GROUP).mask(excluded, QC_EXCLUDED_GROUP)


def ordered(labels, known):
    """Categories in the app's order; any the app did not see are added in natural order, missing and excluded last."""
    present = list(dict.fromkeys(labels))
    natural = lambda s: [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]
    extra = sorted((c for c in present if c not in known), key=lambda s: (s in SPECIAL_GROUPS, natural(s)))
    return [c for c in known if c in present] + extra


OKABE_ITO = ["#0072B2", "#E69F00", "#009E73", "#D55E00", "#CC79A7", "#56B4E9", "#F0E442", "#7f7f7f"]


def category_colours(categories):
    """Okabe-Ito colours in category order; missing and excluded labels are grey."""
    named = [c for c in categories if c not in SPECIAL_GROUPS]
    return {c: "#b0b7c3" if c in SPECIAL_GROUPS else OKABE_ITO[named.index(c) % len(OKABE_ITO)] for c in categories}
`

/** Display transforms (src/core/transforms.ts buildTransform). */
export const TRANSFORM = String.raw`
def transform(x, how, boxcox_lambda=None):
    """The app's display transform. x holds the usable values of the whole selection (NaN elsewhere); values the
    transform cannot define (a log of a non-positive value, say) become NaN and leave the chart. Box-Cox uses the
    lambda the app estimated by maximum likelihood from this selection."""
    v = x.dropna()
    if how == "none":
        return x
    if how == "log2":
        return np.log2(x.where(x > 0))
    if how == "log10":
        return np.log10(x.where(x > 0))
    if how == "sqrt":
        return np.sqrt(x.where(x >= 0))
    if how == "boxcox":
        if boxcox_lambda is None:
            return x * np.nan
        y = x.where(x > 0)
        return np.log(y) if abs(boxcox_lambda) < 1e-12 else (y ** boxcox_lambda - 1) / boxcox_lambda
    if how == "center":
        return x - v.mean() if len(v) else x * np.nan
    if how == "zscore":
        sd = v.std(ddof=1) if len(v) >= 2 else np.nan
        return (x - v.mean()) / sd if sd > 0 else x * np.nan
    if how == "rank":
        return x.rank(method="average")
    raise ValueError(how)
`

/** Figure, titles and point drawing (src/renderer/src/components/chartOptions.ts). */
export const DRAWING = String.raw`
def area(px):
    """Marker area in points squared for a marker drawn px pixels across in the app."""
    return (px * 0.72) ** 2


def new_figure(width, height):
    plt.rcParams.update({"font.size": STYLE["font_size"], "font.family": STYLE["font_family"], "text.color": STYLE["text"],
                         "axes.labelcolor": STYLE["text"], "xtick.color": STYLE["text2"], "ytick.color": STYLE["text2"]})
    fig, ax = plt.subplots(figsize=(width, height), facecolor=STYLE["background"])
    ax.set_facecolor(STYLE["background"])
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
    for side in ("left", "bottom"):
        ax.spines[side].set_color(STYLE["grid"])
    if STYLE["show_grid"]:
        ax.grid(True, color=STYLE["grid"], linewidth=0.8)
        ax.set_axisbelow(True)
    return fig, ax


def titles(fig, title, subtitle):
    top = 1.0
    if STYLE["show_title"]:
        fig.text(0.01, 0.99, title, ha="left", va="top", fontsize=STYLE["font_size"] + 3, fontweight="bold")
        top -= 0.07
    if STYLE["show_subtitle"]:
        fig.text(0.01, 0.99 if not STYLE["show_title"] else 0.925, subtitle, ha="left", va="top",
                 fontsize=STYLE["font_size"] - 1, color=STYLE["text2"], wrap=True)
        top -= 0.06
    fig.tight_layout(rect=(0, 0, 1, top))


def draw_points(ax, x, y, is_flagged, is_unresolved, colours=None, size=None, flag_extra=2):
    """Circles; QC-flagged values as triangles; unresolved formatting as open diamonds. colours: one per point
    (colour-by), or None for the style's colours."""
    size = STYLE["point_size"] if size is None else size
    x, y = np.asarray(x, float), np.asarray(y, float)
    fl = np.asarray(is_flagged, bool)
    un = np.asarray(is_unresolved, bool) & ~fl
    plain = ~fl & ~un
    pick = lambda m, default: default if colours is None else list(np.asarray(colours, dtype=object)[m])
    common = dict(alpha=STYLE["opacity"], edgecolors="white", linewidths=0.5, zorder=3)
    ax.scatter(x[plain], y[plain], s=area(size), c=pick(plain, STYLE["point"]), marker="o", **common)
    ax.scatter(x[fl], y[fl], s=area(size + flag_extra), c=pick(fl, STYLE["flag"]), marker="^", **common)
    ax.scatter(x[un], y[un], s=area(size), marker="D", facecolors="none", edgecolors=pick(un, STYLE["unresolved"]),
               linewidths=1.4, zorder=3)
    return int(fl.sum()), int(un.sum())


def legend(ax, colours=None, colour_title=None, n_flagged=0, n_unresolved=0):
    handles = []
    if colours:
        if colour_title:
            handles.append(Line2D([], [], linestyle="none", label=colour_title + ":"))
        handles += [Line2D([], [], marker="o", linestyle="none", color=c, label=name) for name, c in colours.items()]
    if n_flagged:
        handles.append(Line2D([], [], marker="^", linestyle="none", color=STYLE["flag"], label="QC flag (included)"))
    if n_unresolved:
        handles.append(Line2D([], [], marker="D", linestyle="none", markerfacecolor="none", color=STYLE["unresolved"],
                              label="Unresolved formatting"))
    if handles:
        ax.legend(handles=handles, loc="upper left", bbox_to_anchor=(1.01, 1), frameon=False, fontsize=STYLE["font_size"] - 1)


def in_bounds(v, lo, hi):
    return (v >= (-np.inf if lo is None else lo)) & (v <= (np.inf if hi is None else hi))
`

/** The deterministic jitter the app uses for points beside a box (src/renderer/src/components/EChart.tsx jitter). */
export const JITTER = String.raw`
def jitter(seed):
    x = np.sin(np.asarray(seed, float) * 12.9898 + 78.233) * 43758.5453
    return (x - np.floor(x)) * 2 - 1
`

/** Freedman-Diaconis bins rounded to a nice width (src/core/chartData.ts histogramBins). */
export const HISTOGRAM_BINS = String.raw`
def histogram_bins(values):
    xs = np.sort(np.asarray(values, float))
    xs = xs[np.isfinite(xs)]
    n = len(xs)
    if not n:
        return None
    q1, q3 = np.percentile(xs, [25, 75])
    lo, hi = xs[0], xs[-1]
    spread = hi - lo
    w = 2 * (q3 - q1) * n ** (-1 / 3)
    if not w > 0:
        w = spread / np.ceil(np.log2(n) + 1) if spread > 0 else 1.0
    w = max(w, spread / 100)
    p = 10 ** np.floor(np.log10(w))
    w = next((m * p for m in (1, 2, 2.5, 5, 10) if m * p >= w * (1 - 1e-12)), 10 * p)
    start = np.floor(lo / w) * w
    bins = max(1, int(np.ceil((hi - start) / w + 1e-9)))
    return start, w, bins


def bin_of(values, start, width, bins):
    return np.minimum(bins - 1, np.floor((np.asarray(values, float) - start) / width + 1e-9)).astype(int)
`

/** Least-squares line with 95% confidence and prediction bands (src/core/analysis.ts linearFit). */
export const LINEAR_FIT = String.raw`
def linear_fit(xs, ys, grid):
    """Ordinary least squares y = a + b x with 95% confidence and prediction bands at grid; None when it is undefined."""
    from scipy import stats
    xs, ys = np.asarray(xs, float), np.asarray(ys, float)
    n = len(xs)
    if n < 3:
        return None
    mx, my = xs.mean(), ys.mean()
    sxx = ((xs - mx) ** 2).sum()
    if sxx == 0:
        return None
    b = ((xs - mx) * (ys - my)).sum() / sxx
    a = my - b * mx
    sigma = np.sqrt(((ys - (a + b * xs)) ** 2).sum() / (n - 2))
    t = stats.t.ppf(0.975, n - 2)
    fit = a + b * grid
    se = sigma * np.sqrt(1 / n + (grid - mx) ** 2 / sxx)
    sp = sigma * np.sqrt(1 + 1 / n + (grid - mx) ** 2 / sxx)
    return {"intercept": a, "slope": b, "fit": fit, "lower": fit - t * se, "upper": fit + t * se,
            "pred_lower": fit - t * sp, "pred_upper": fit + t * sp}
`

/** Mean and its 95% t interval (src/core/analysis.ts describe). */
export const MEAN_CI = String.raw`
def mean_ci(values):
    from scipy import stats
    v = np.asarray(values, float)
    if len(v) < 2:
        return None
    m, se = v.mean(), v.std(ddof=1) / np.sqrt(len(v))
    t = stats.t.ppf(0.975, len(v) - 1)
    return m, m - t * se, m + t * se
`

/** Diverging scale for correlation and heatmap views (chartOptions DIVERGING; missing is its own grey, never zero). */
export const DIVERGING = String.raw`
from matplotlib.colors import LinearSegmentedColormap

DIVERGING = LinearSegmentedColormap.from_list(
    "bari_diverging", ["#2166ac", "#67a9cf", "#d1e5f0", "#f7f7f7", "#fddbc7", "#ef8a62", "#b2182b"])
DIVERGING.set_bad("#c9ced8")
`
