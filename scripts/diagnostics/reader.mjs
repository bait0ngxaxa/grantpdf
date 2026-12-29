/** Accepts only a plain MySQL URL. Callers never fall back to DATABASE_URL. */
export function connection(raw) {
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
    return url.href;
}

/**
 * Runs a task with a query function on an account that holds nothing but USAGE
 * and SELECT grants. The client is always disconnected.
 */
export async function withReader(url, signal, task, onDisconnectFailure) {
    let client;
    try {
        // Never enable Prisma debug traces for diagnostic credentials or query parameters.
        delete process.env.DEBUG;
        delete process.env.RUST_LOG;
        const { PrismaClient, Prisma } = await import("@prisma/client");
        client = new PrismaClient({ datasourceUrl: url, log: [], errorFormat: "minimal" });
        const read = async (query) => {
            signal.throwIfAborted();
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
        return await task(read);
    } finally {
        try {
            await client?.$disconnect();
        } catch {
            onDisconnectFailure();
        }
    }
}
