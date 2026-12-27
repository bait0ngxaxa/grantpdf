import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createChecks, finish, render } from "./report.mjs";

const usage =
    "diagnostics:integrity [--mode=quick|deep] [--format=text|json] [--batch-size=1..1000] [--concurrency=1..8] [--sample-limit=0..100] [--storage-root=/absolute/path] | --help";
export function parse(args) {
    const options = {
        mode: "quick",
        format: "text",
        batchSize: 200,
        concurrency: 2,
        sampleLimit: 10,
        root: resolve("storage"),
    };
    const seen = new Set();
    for (const arg of args) {
        const match = /^--([a-z-]+)=(.+)$/.exec(arg);
        if (!match || seen.has(match[1])) throw Error();
        const [, key, v] = match;
        seen.add(key);
        if (key === "mode" && ["quick", "deep"].includes(v)) options.mode = v;
        else if (key === "format" && ["text", "json"].includes(v)) options.format = v;
        else if (key === "storage-root" && isAbsolute(v) && !v.includes("\0")) options.root = v;
        else {
            if (!/^(0|[1-9][0-9]{0,3})$/.test(v)) throw Error();
            const n = Number(v);
            if (key === "batch-size" && n >= 1 && n <= 1000) options.batchSize = n;
            else if (key === "concurrency" && n >= 1 && n <= 8) options.concurrency = n;
            else if (key === "sample-limit" && n <= 100) options.sampleLimit = n;
            else throw Error();
        }
    }
    return options;
}
function connection(raw) {
    if (!raw || /\s|[?#\\]|%(?![\da-f]{2})/i.test(raw)) throw Error();
    if (!/^mysql:\/\/[^/@]+@[^/]+\/[\w-]+$/.test(raw)) throw Error();
    const url = new URL(raw);
    if (
        url.protocol !== "mysql:" ||
        !url.username ||
        !url.password ||
        !url.hostname ||
        url.port === "0" ||
        !/^\/[\w-]+$/.test(url.pathname)
    )
        throw Error();
    url.search = "connection_limit=1&connect_timeout=5&socket_timeout=30";
    return url.href;
}
async function main(args) {
    if (args.length === 1 && args[0] === "--help") {
        process.stdout.write(usage + "\n");
        return 0;
    }
    let options, url;
    try {
        options = parse(args);
    } catch {
        console.error("Invalid arguments. " + usage);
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
    const checks = createChecks(options);
    let client;
    try {
        // Never enable Prisma debug traces for diagnostic credentials or query parameters.
        delete process.env.DEBUG;
        delete process.env.RUST_LOG;
        const { PrismaClient, Prisma } = await import("@prisma/client");
        const { inspectDatabase } = await import("./database.mjs");
        client = new PrismaClient({ datasourceUrl: url, log: [], errorFormat: "minimal" });
        const read = async (query) => {
            controller.signal.throwIfAborted();
            return client.$queryRaw(query);
        };
        const grants = await read(Prisma.sql`SHOW GRANTS`);
        if (
            !grants.length ||
            grants.some(
                (row) =>
                    !/^GRANT (USAGE|SELECT) ON .* TO /i.test(String(Object.values(row)[0])) ||
                    /WITH GRANT OPTION/i.test(String(Object.values(row)[0])),
            )
        )
            throw Error();
        await inspectDatabase(read, checks, options, controller.signal);
    } catch {
        for (const c of Object.values(checks))
            if (c.executionStatus !== "SKIPPED")
                c.partial("connection, SELECT-only grants or runtime unavailable");
    } finally {
        try {
            await client?.$disconnect();
        } catch {
            checks.D17.partial("disconnect failed");
        }
    }
    if (controller.signal.aborted) checks.D17.partial("interrupted");
    const report = finish(options, startedAt, checks);
    if (report.exitCode === 2)
        console.error(
            "Diagnostics incomplete. Check runtime, read permissions and report reasons.",
        );
    process.stdout.write(render(report, options.format) + "\n");
    return report.exitCode;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2))
        .then((code) => {
            process.exitCode = code;
        })
        .catch(() => {
            console.error("Diagnostics unavailable");
            process.exitCode = 2;
        });
}
