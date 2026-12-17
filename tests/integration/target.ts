export function testDatabase(env: NodeJS.ProcessEnv): string {
    const url = env.TEST_DATABASE_URL;
    const port = Number(env.TEST_MYSQL_PORT);
    if (
        env.NODE_ENV !== "test" ||
        env.GRANTPDF_INTEGRATION !== "1" ||
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535 ||
        !url ||
        !/^mysql:\/\/grant_test:[a-f0-9]{64}@127\.0\.0\.1:\d+\/grantpdf_ci$/.test(url) ||
        !url.endsWith(`:${port}/grantpdf_ci`) ||
        env.DATABASE_URL !== url
    ) {
        throw new Error("Refusing unverified integration database");
    }
    return url;
}
