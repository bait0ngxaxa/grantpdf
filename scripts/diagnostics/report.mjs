const definitions = [
    ["Database baseline", "Compare lifecycle totals across runs."],
    ["User purge baseline", "Check deletion timestamps and purge deadlines."],
    ["Cross-owner file purge risk", "Review uploader purge before project files are lost."],
    ["Cross-owner report purge risk", "Review cascades through submitter and primary file."],
    ["Deletion health", "Separate worker selection, retention waits and manual review. Verify admission before deletion."],
    ["Active physical files", "Verify mount and access before investigating missing files."],
    ["Orphan candidates", "Recheck old paths against backups and concurrent uploads."],
    ["Storage metadata", "Compare legacy zero sizes and shared references with storage."],
    ["File size integrity", "Review ambiguous sizes. Account balances and release simulations are retired historical data."],
    ["Report file relationships", "Verify submitter, project and primary file."],
    ["Report review state", "Compare review evidence with historical reviewer lifecycle."],
    ["Project lifecycle", "Distinguish archives from possible later writes."],
    ["Idempotency health", "Review leases, recovery and resource evidence without replay."],
    ["Contract counters", "Compare next numbers with issuance records by Bangkok year."],
    ["Notification relationships", "Check recipients, historical null links and report states."],
    ["Domain statuses", "Compare unexpected values with release history."],
    [
        "Database and migrations",
        "Verify grants, schema availability and migration records independently.",
    ],
];
const levels = ["INFO", "LOW", "MEDIUM", "HIGH"];

/** Counts observations independently of the bounded example buffer. */
export function createChecks({ mode, sampleLimit }) {
    return Object.fromEntries(
        definitions.map(([title, investigate], i) => {
            const id = "D" + String(i + 1).padStart(2, "0");
            const skip = mode === "quick" && [5, 6].includes(i);
            const check = {
                id,
                title,
                investigate,
                executionStatus: skip ? "SKIPPED" : "COMPLETED",
                severity: "INFO",
                findingCount: 0,
                countKind: skip ? "not requested" : "observed",
                metrics: {},
                samples: [],
                reasons: skip ? ["quick mode"] : [],
                count(key, n = 1) {
                    this.metrics[key] = (this.metrics[key] ?? 0) + n;
                },
                sample(data, priority = false) {
                    if (!sampleLimit) return;
                    for (const [key, value] of Object.entries(data)) {
                        if (
                            (key === "id" || key.endsWith("Id")) &&
                            key !== "opaqueId" &&
                            value !== null && value !== undefined &&
                            typeof value !== "bigint" &&
                            !Number.isSafeInteger(value)
                        )
                            throw Error();
                    }
                    if (priority) {
                        this.samples.unshift(data);
                        this.samples.length = Math.min(sampleLimit, this.samples.length);
                    } else if (this.samples.length < sampleLimit) this.samples.push(data);
                },
                // Report affected records once while retaining overlapping reasons.
                affected(reasons, data, level) {
                    if (!reasons.length) return;
                    for (const reason of reasons.slice(1)) this.count(reason);
                    this.issue(reasons[0], { ...data, reasons }, level, level === "HIGH");
                },
                issue(reason, data = {}, level = "MEDIUM", priority = false) {
                    this.count(reason);
                    this.findingCount++;
                    if (levels.indexOf(level) > levels.indexOf(this.severity))
                        this.severity = level;
                    this.sample({ reason, ...data }, priority);
                },
                partial(reason) {
                    this.executionStatus = "INCOMPLETE";
                    this.countKind = "partial";
                    if (!this.reasons.includes(reason)) this.reasons.push(reason);
                },
            };
            return [id, check];
        }),
    );
}
export function finish(options, startedAt, checks) {
    const list = Object.values(checks);
    const summary = {
        completed: 0,
        skipped: 0,
        incomplete: 0,
        errors: 0,
        high: 0,
        medium: 0,
        low: 0,
    };
    for (const c of list) {
        summary[c.executionStatus.toLowerCase()]++;
        if (c.severity !== "INFO") summary[c.severity.toLowerCase()]++;
    }
    return {
        schemaVersion: 1,
        readOnly: true,
        mode: options.mode,
        startedAt,
        finishedAt: new Date().toISOString(),
        summary,
        checks: list,
        exitCode:
            summary.incomplete || summary.errors ? 2 : list.some((c) => c.findingCount) ? 1 : 0,
    };
}
export function render(report, format) {
    const json = (value) =>
        JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v));
    if (format === "json") return json(report);
    return [
        `${report.mode} ${report.startedAt} – ${report.finishedAt} ${json(report.summary)}`,
        ...report.checks.map(
            (
                c,
            ) => `${c.id} ${c.title} | ${c.executionStatus} ${c.severity} ${c.findingCount} (${c.countKind}) ${c.reasons.join(", ")}
  ${json(c.metrics)} ${json(c.samples)}
  ${c.investigate}`,
        ),
    ].join("\n");
}
