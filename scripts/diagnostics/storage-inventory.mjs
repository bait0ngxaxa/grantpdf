import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { connection, withReader } from "./reader.mjs";

const usage =
    "diagnostics:storage-inventory [--format=text|json] [--batch-size=1..1000] [--concurrency=1..8] [--sample-limit=0..1000] [--storage-root=/absolute/path] [--user-id=ID] [--project-id=ID] [--include-records] [--include-consistent] | --help";
const mutation = /^--?(apply|execute|repair|fix|delete|remove|clean|cleanup|backfill|write|update|force|quarantine|migrate|commit)([=-]|$)/i;
const limits = {
    "batch-size": ["batchSize", 1, 1000],
    concurrency: ["concurrency", 1, 8],
    "sample-limit": ["sampleLimit", 0, 1000],
    "user-id": ["userId", 1, 2147483647],
    "project-id": ["projectId", 1, 2147483647],
};
const switches = { "include-records": "includeRecords", "include-consistent": "includeConsistent" };

class MutationRefused extends Error {}

export function parseInventory(args) {
    const options = {
        format: "text",
        batchSize: 100,
        concurrency: 2,
        sampleLimit: 100,
        userId: null,
        projectId: null,
        includeRecords: false,
        includeConsistent: false,
        root: resolve("storage"),
    };
    const seen = new Set();
    for (const arg of args) {
        if (mutation.test(arg)) throw new MutationRefused();
        const match = /^--([a-z-]+)(?:=(.+))?$/.exec(arg);
        if (!match || seen.has(match[1])) throw Error();
        const [, key, value] = match;
        seen.add(key);
        if (Object.hasOwn(switches, key) && value === undefined) options[switches[key]] = true;
        else if (value === undefined) throw Error();
        else if (key === "format" && ["text", "json"].includes(value)) options.format = value;
        else if (key === "storage-root" && isAbsolute(value) && !value.includes("\0")) options.root = value;
        else if (Object.hasOwn(limits, key) && /^(0|[1-9][0-9]{0,9})$/.test(value)) {
            const [name, min, max] = limits[key];
            const number = Number(value);
            if (number < min || number > max) throw Error();
            options[name] = number;
        } else throw Error();
    }
    return options;
}

async function main(args) {
    if (args.length === 1 && args[0] === "--help") {
        process.stdout.write(usage + "\n");
        return 0;
    }
    let options, url;
    try {
        options = parseInventory(args);
    } catch (error) {
        console.error(
            (error instanceof MutationRefused
                ? "This tool only reads. It has no mutation mode. "
                : "Invalid arguments. ") + usage,
        );
        return 2;
    }
    try {
        url = connection(process.env.DIAGNOSTICS_DATABASE_URL);
    } catch {
        console.error("Missing or invalid DIAGNOSTICS_DATABASE_URL");
        return 2;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    const startedAt = new Date().toISOString();
    const problems = [];
    let evidence;
    try {
        evidence = await withReader(
            url,
            controller.signal,
            async (read) => {
                const { collectEvidence } = await import("./inventoryEvidence.mjs");
                return collectEvidence(read, options, controller.signal);
            },
            () => problems.push("disconnectFailed"),
        );
    } catch {
        // Nothing was read, so there is no partial evidence worth reporting.
        console.error(
            controller.signal.aborted
                ? "Inventory interrupted"
                : "Inventory unavailable. Check the connection, SELECT-only grants and runtime.",
        );
        return 2;
    }
    if (controller.signal.aborted) problems.push("interrupted");
    const { assessInventory } = await import("./inventoryAssessment.mjs");
    const { buildInventoryReport, renderInventory } = await import("./inventoryReport.mjs");
    const report = buildInventoryReport({
        evidence,
        inventory: assessInventory(evidence),
        options,
        startedAt,
        problems,
    });
    if (report.exitCode === 2)
        console.error("Inventory incomplete: " + report.coverage.incompleteReasons.join(", "));
    process.stdout.write(renderInventory(report, options.format) + "\n");
    return report.exitCode;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2))
        .then((code) => {
            process.exitCode = code;
        })
        .catch(() => {
            console.error("Inventory unavailable");
            process.exitCode = 2;
        });
}
