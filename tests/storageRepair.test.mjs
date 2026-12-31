import { expect, it } from "vitest";
import { parse } from "../scripts/maintenance/storage-repair.mjs";
import { credentials, usage } from "../scripts/maintenance/database.mjs";
import { validate } from "../scripts/maintenance/review.mjs";
import { planDigest } from "../scripts/diagnostics/repairPlan.mjs";

const args = ["--mode=apply", "--policy=A2", "--user-id=42", "--confirm-user-id=42",
    "--manifest=/private/a.json", "--expected-plan-digest=" + "a".repeat(64),
    "--expected-binding=" + "1".repeat(64), "--backup-reference=example",
    "--confirm-restored-backup", "--confirm-maintenance-window"];

it("requires every authorization exactly once and accepts no bypasses", () => {
    expect(parse(args)).toMatchObject({ write: true, userId: 42 });
    for (const arg of args) {
        expect(() => parse(args.filter(a => a !== arg))).toThrow();
        expect(() => parse([...args, arg])).toThrow();
    }
    for (const arg of ["--all", "--force", "--ignore-checksum", "--ignore-quota", "--skip-validation",
        "--password=secret", "--unknown"]) expect(() => parse([...args, arg])).toThrow();
    for (const arg of ["--user-id=*", "--user-id=1-2", "--user-id=0", "--user-id=2147483648",
        "--confirm-user-id=6", "--expected-plan-digest=bad", "--backup-reference=", "--manifest=relative",
        "--policy=A1", "--mode=auto"]) {
        expect(() => parse(args.map(a => a.split("=")[0] === arg.split("=")[0] ? arg : a))).toThrow();
    }
});

it("never substitutes application or diagnostic credentials", () => {
    const reader = "mysql://reader:synthetic@localhost/sandbox";
    const env = { DIAGNOSTICS_DATABASE_URL: reader, DATABASE_URL: reader };
    expect(credentials(env, false)).toEqual({ reader });
    for (const url of [undefined, reader, reader.replace("reader", "root"),
        "mysql://writer:synthetic@localhost/other", "mysql://writer:synthetic@elsewhere/sandbox"])
        expect(() => credentials({ ...env, STORAGE_REPAIR_DATABASE_URL: url }, true)).toThrow();
});

it("compares the entire submitted document, even for self-consistent altered digests", () => {
    const plan = { complete: true, requestedUserId: null, generatedAt: new Date().toISOString(),
        references: [{ id: 1, action: "NO_CHANGE" }] };
    plan.planDigest = planDigest(plan);
    validate(plan, plan.planDigest, plan);
    for (const patch of [{ schemaVersion: 42 }, { plannerVersion: "other" }, { complete: false },
        { references: [...plan.references, ...plan.references] }, { references: [{ action: "DELETE" }] },
        { references: [] }, { requestedUserId: 6 }, { bytes: -1 }, { checksum: null }]) {
        const changed = { ...plan, ...patch };
        expect(() => validate(changed, plan.planDigest, plan)).toThrow();
        changed.planDigest = planDigest(changed);
        expect(() => validate(changed, changed.planDigest, plan)).toThrow();
    }
});

it("retains the uploader charge but refuses archived projects and former co-owners", () => {
    const project = { id: 15, userId: 7, allowCoOwners: true, deleted_at: null };
    const state = { users: [{ id: 6, status: "active" }], projects: [project],
        members: [{ projectId: 15, coOwnerUserId: 6 }], attachments: [],
        files: [{ id: 1, userId: 6, projectId: 15, deletion_status: "active", deletion_last_error: null, bytes: "50" }] };
    expect(usage(state, 6)).toBe("50");
    project.deleted_at = new Date();
    expect(() => usage(state, 6)).toThrow("PROJECT_UNAVAILABLE");
    project.deleted_at = null;
    state.members = [];
    expect(() => usage(state, 6)).toThrow("PROJECT_MEMBERSHIP_REQUIRED");
});

it("charges the uploader exactly up to the boundary and refuses invalid sizes", () => {
    const state = { users: [{ id: 6, status: "active" }], projects: [], members: [],
        files: [{ id: 1, userId: 6, projectId: null, deletion_status: "active", deletion_last_error: null,
            bytes: "1073741823" }], attachments: [{ userFileId: 1, fileSize: 1 }] };
    expect(usage(state, 6)).toBe("1073741824");
    for (const bytes of ["0", "-1", "1073741824", "18446744073709551615", "invalid"]) {
        state.files[0].bytes = bytes;
        expect(() => usage(state, 6)).toThrow();
    }
});
