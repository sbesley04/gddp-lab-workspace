# Workbook semantics (how to document a study workbook)

The detailed notes about the lab's real study workbook are kept **out of this repository**, because they describe unpublished study data and name collaborators. Keep them locally in `docs/private/WORKBOOK_SEMANTICS.md` (git-ignored).

## What to record locally for each study workbook

- **Structure:** sheets, number of rows, participants, visits and columns; blank columns; identifier formats; value types; formulas; comments (legacy or threaded).
- **Column groups:** how borders group columns, compared with any groups the legend lists, and which names are tentative.
- **Source attribution:** each legend font colour, the source it denotes, and whether the workbook uses it exactly, tentatively (default text colour) or not at all; multi-source (rich-text) headers and any alias inconsistencies.
- **QC highlights:** each legend fill colour, how many cells use it exactly, near-matches that need curator review, and undocumented highlights that stay unresolved.
- **Unresolved metadata:** units, specimens, score types and definitions that are unknown, and ambiguous headers.
- **Curator decisions needed:** each open question, so it can be resolved in the app's Data quality and Measurements pages.

## How the app treats these semantics (applies to any workbook)

- Legend colours are matched exactly (theme colour + tint, or RGB). Colours that only resemble a legend QC colour, within a column group that uses that QC colour, are marked **needs review** and are never confirmed or excluded automatically.
- Undocumented highlights remain **unresolved formatting** and are never an automatic exclusion.
- Default text colour is indistinguishable from a legend's "black" source, so that attribution is **tentative**. Only the exact default counts: no colour, automatic, system text colour, or theme "Text 1" without a tint. A grey made from "Text 1" with a tint (for example "Text 1, lighter 50%") is a deliberate colour: it is matched against the legend like any other, and flagged when the legend does not describe it.
- Colour can come from rich-text runs instead of the cell font (the cell font stays black, the text is red). For headers, legend labels and value cells, when every run with visible text has the same colour, that colour is used. Spaces and "/" separators are ignored. When the runs differ, a header is read as a multi-source header, as before; a value cell keeps its cell font.
- Participant identifiers stored as numbers are imported as the stored number. When a number format adds leading zeros (Excel shows 0012, the cell holds 12), the identifier is still imported as 12, so it matches earlier versions. The import shows a warning with the column, the number format and the cells affected. If the padded form is the real identifier, store the identifiers as text in the source.
- Merged cells are read but never filled in. When a participant or visit cell is empty because it sits inside a merged range, the import error names the range and asks for the sheet to be unmerged and the value filled down before import.
- Comment text is preserved as data; comment authors are never exported.

## Data dictionary values

A REDCap data dictionary writes ordinary append-only revisions. They show as "Data dictionary · …", not as a curator's value. A later dictionary may replace values an earlier dictionary set. It never replaces a value a curator set.

The revision table has no column for where a value came from, so a dictionary value is recognised without a schema change. A revision counts as a dictionary value only when both hold:

- its reason is the one the dictionary import writes ("REDCap data dictionary (SHA-256 …)"); and
- the audit log has the matching dictionary import entry: same dataset version, same checksum prefix, same author, written within a minute.

A curator who types that reason by hand has no matching audit entry, so the value stays a curator value. Dictionary imports made before this rule was added are recognised in the same way, because they wrote the same reason and audit entry. A value carried over to a re-imported version stays a dictionary value when the revision it was carried from is one and the value is unchanged.

The expected counts used by the opt-in reference test live in `tests/reference/expected.local.json` (git-ignored); see [DEVELOPING.md](DEVELOPING.md).
