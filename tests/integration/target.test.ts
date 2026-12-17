import { expect, it } from "vitest";
import { testDatabase } from "./target";

const url = `mysql://grant_test:${"a".repeat(64)}@127.0.0.1:49152/grantpdf_ci`;
const target = {
    NODE_ENV: "test",
    GRANTPDF_INTEGRATION: "1",
    TEST_MYSQL_PORT: "49152",
    TEST_DATABASE_URL: url,
    DATABASE_URL: url,
} as const;

it("accepts the isolated target and requires both opt-in and matching Prisma settings", () => {
    expect(testDatabase(target)).toBe(url);
    for (const key of Object.keys(target)) {
        expect(() => testDatabase({ ...target, [key]: undefined })).toThrow("Refusing");
    }
});

it("rejects remote, ambiguous and non-test targets even if both URLs agree", () => {
    for (const unsafe of [
        url.replace("127.0.0.1", "db.example.invalid"),
        url.replace("grantpdf_ci", "grantpdf"),
        url.replace("49152", "3306"),
        url + "?schema=other",
        url + "/../grantpdf_ci",
    ]) {
        expect(() =>
            testDatabase({ ...target, TEST_DATABASE_URL: unsafe, DATABASE_URL: unsafe }),
        ).toThrow("Refusing");
    }
});
