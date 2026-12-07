# Roadmap

Architectural boundaries already exist for each item below. Item 6 is partly implemented; the others are not started.

This list is not in priority order. [STRATEGY.md](STRATEGY.md) sets the order and lists the work that should come first.

1. **Longitudinal data.**
   - The data model already separates scheduled visit names (`visit.event_name`) from actual dates (`visit.actual_date`, never inferred).
   - Next steps: visit windows, explicit missing-visit rules, change-from-baseline views and treatment timelines. The `observation_context.treatment_exposure` column is reserved for exposure data.
2. **Statistician-approved analysis templates.**
   - These would cover repeated-measures methods, diagnostics, effect sizes with uncertainty, multiplicity handling, and reproducible code/environment exports.
   - Each would be validated against statistician-provided reference cases before release.
   - They would be a separate module next to `src/core/stats.ts`, fed by the same `computeSelection` output.
   - Covariate adjustment, paired tests and PERMANOVA belong here. Covariate tags and PCA already exist, as exploratory tools only.
3. **REDCap.** Done for files (0.4.0): record exports import as CSV, a data dictionary import fills in tentative metadata, and two dataset versions can be compared. Still to do: repeating instruments, source reconciliation, and API import, which would be an explicit opt-in because the app is otherwise offline.
4. **Optional AI assistance with the user's own key.** Implement `AnalysisAssistantProvider` (`src/core/assistant.ts`) with:
   - explicit provider and key setup;
   - keys stored in the OS keychain;
   - an exact payload preview;
   - user-initiated sending, with cancellation;
   - cost display;
   - graceful offline and rate-limit behaviour.

   Provider documentation must be re-verified before any compatibility is promised. The research-context ZIP stays the default path, with no API.
5. **Cross-study discovery.** This needs curated study metadata, variable aliases and ontology IDs, and compatible units, specimens and assays.
   - Proposed matches are reviewable suggestions that link to their evidence and dataset version.
   - Human, animal and cell-study evidence are kept distinct.
   - No unattended hypothesis searching.
6. **Agent-readable interface (MCP).** A first version exists (source only, not in the installers): a read-only stdio server that returns aggregate results with small-cell suppression and an access log ([MCP.md](MCP.md)). Still to do:
   - an IRB/DUA decision before it is used with a real project;
   - an optional pseudonymous row-level mode;
   - writing saved views back to the app, which needs the project lock and an explicit user step;
   - per-project permissions beyond file access.

   Source documents must never be able to change agent instructions.
7. **Multi-user operation.** A purpose-built service with authentication and concurrency control, replacing file-based sharing.
8. **More chart types.** Visit-trajectory charts once multi-visit data exists, violin plots and facet-by. Point shapes stay reserved for QC flags.
