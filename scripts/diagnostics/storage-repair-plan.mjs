import { pathToFileURL } from "node:url";
import { connection, withReader } from "./reader.mjs";
import { parseInventory } from "./storage-inventory.mjs";

const usage = "diagnostics:storage-repair-plan --policy=A2 [--output=summary|manifest] [--format=json] " +
    "[--batch-size=1..1000] [--concurrency=1..8] [--storage-root=/absolute/path] [--user-id=ID] | --help";

export function parsePlan(args) {
    const common = [];
    let policy, output;
    for (const arg of args) {
        if (arg === "--policy=A2" && !policy) policy = "A2";
        else if (/^--output=(summary|manifest)$/.test(arg) && !output) output = arg.slice(9);
        else if (arg === "--format=json" || /^--(batch-size|concurrency|storage-root|user-id)=/.test(arg)) common.push(arg);
        else throw Error();
    }
    if (!policy) throw Error();
    return { ...parseInventory(common), output: output ?? "summary" };
}

async function main(args) {
    if (args.length === 1 && args[0] === "--help") {
        process.stdout.write(usage + "\n");
        return 0;
    }
    let options, url;
    try {
        options = parsePlan(args);
        url = connection(process.env.DIAGNOSTICS_DATABASE_URL);
    } catch {
        console.error("Check arguments and DIAGNOSTICS_DATABASE_URL. " + usage);
        return 2;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    const { collectPlanEvidence } = await import("./repairSources.mjs");
    const { buildPlan, renderPlan } = await import("./repairPlan.mjs");
    const evidence = await withReader(url, controller.signal,
        (read) => collectPlanEvidence(read, options, controller.signal), stop);
    controller.signal.throwIfAborted();
    const report = buildPlan(evidence, options);
    if (!report.complete) console.error("Incomplete inspection. " + report.blockingReasons.join(", "));
    process.stdout.write(renderPlan(report) + "\n");
    return report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    }).catch(() => {
        console.error("Planner unavailable. Check SELECT-only grants, storage and interruption.");
        process.exitCode = 2;
    });
}
