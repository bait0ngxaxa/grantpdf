import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { testDatabase } from "./target";

function docker(args: string[], env = process.env, input?: string): string {
    const wsl = process.platform === "win32" && process.env.GRANTPDF_WSL === "1";
    return execFileSync(wsl ? "wsl.exe" : "docker", wsl ? ["--exec", "docker", ...args] : args, {
        env,
        input,
        encoding: "utf8",
    }).trim();
}

async function main(): Promise<void> {
    if (process.argv[2] !== "--isolated-mysql") throw new Error("Missing MySQL opt-in");
    const password = randomBytes(32).toString("hex");
    const id = docker(
        [
            "run",
            "--detach",
            "--rm",
            "-e",
            "MYSQL_PASSWORD",
            "-e",
            "MYSQL_ROOT_PASSWORD",
            "-e",
            "TZ=Asia/Bangkok",
            "-e",
            "MYSQL_DATABASE=grantpdf_ci",
            "-e",
            "MYSQL_USER=grant_test",
            "-p",
            "127.0.0.1::3306",
            "--health-cmd",
            "mysqladmin ping -h 127.0.0.1 --silent",
            "--health-interval",
            "2s",
            "--health-timeout",
            "3s",
            "--health-retries",
            "45",
            "mysql:8.0",
            "--character-set-server=utf8mb4",
            "--collation-server=utf8mb4_unicode_ci",
        ],
        {
            ...process.env,
            MYSQL_PASSWORD: password,
            MYSQL_ROOT_PASSWORD: randomBytes(32).toString("hex"),
            WSLENV: "MYSQL_PASSWORD/u:MYSQL_ROOT_PASSWORD/u",
        },
    );
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid Docker container ID");

    try {
        const binding = docker(["port", id, "3306/tcp"]);
        const port = /^127\.0\.0\.1:(\d+)$/.exec(binding)?.[1];
        const url = `mysql://grant_test:${password}@127.0.0.1:${port}/grantpdf_ci`;
        const readerPassword = randomBytes(32).toString("hex");
        const env = {
            ...process.env,
            NODE_ENV: "test",
            GRANTPDF_INTEGRATION: "1",
            REDIS_URL: "",
            TEST_MYSQL_PORT: port,
            TEST_READER_PASSWORD: readerPassword,
            TEST_DATABASE_URL: url,
            DATABASE_URL: url,
        } as const;
        testDatabase(env);
        const deadline = Date.now() + 120_000;
        while (docker(["inspect", "-f", "{{.State.Health.Status}}", id]) !== "healthy") {
            if (Date.now() > deadline) throw new Error("MySQL readiness timed out");
            await delay(1500);
        }

        // Only the freshly created, guarded test container receives this account.
        docker(
            ["exec", "-i", id, "sh", "-c", 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot'],
            process.env,
            `CREATE USER 'diagnostic_reader'@'%' IDENTIFIED BY '${readerPassword}';
             GRANT SELECT ON grantpdf_ci.* TO 'diagnostic_reader'@'%';`,
        );

        const run = (script: string, ...args: string[]): void => {
            execFileSync(process.execPath, [script, ...args], { env, stdio: "inherit" });
        };
        const prisma = "node_modules/prisma/build/index.js";
        const schema = "prisma/schema.prisma";
        run(prisma, "db", "execute", "--schema", schema, "--file", "tests/integration/ready.sql");
        run(prisma, "migrate", "deploy");
        run(
            prisma,
            "migrate",
            "diff",
            "--from-schema-datasource",
            schema,
            "--to-schema-datamodel",
            schema,
            "--exit-code",
        );
        // Verify exit 0 on the migrated baseline before test files create application rows.
        const reader = new URL(testDatabase(env));
        reader.username = "diagnostic_reader";
        reader.password = readerPassword;
        execFileSync(
            process.execPath,
            [
                "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
                "scripts/diagnostics/data-integrity-check.mjs",
                "--sample-limit=0",
            ],
            { env: { ...env, DIAGNOSTICS_DATABASE_URL: reader.href } },
        );
        run(
            "node_modules/vitest/vitest.mjs",
            "run",
            "--config",
            "tests/integration/vitest.config.ts",
        );
    } finally {
        docker(["rm", "-f", id]);
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Integration failed");
    process.exitCode = 1;
});
