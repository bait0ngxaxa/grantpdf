import { defineConfig } from "vitest/config";
import base from "../../vitest.config";
import { testDatabase } from "./target";

testDatabase(process.env);

export default defineConfig({
    resolve: base.resolve,
    test: {
        environment: "node",
        include: ["tests/integration/**/*.mysql.ts"],
        fileParallelism: false,
        allowOnly: false,
    },
});
