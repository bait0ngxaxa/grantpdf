import { planDigest } from "../diagnostics/repairPlan.mjs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { check, Stop, uuid, directories, exclusive, privateJson, operations, save, publish,
    runtimeUid, journalVersion, settleJournal, verifyCopy } from "./files.mjs";
import { credentials, transaction, inspectMarker } from "./database.mjs";
import { review, postcheck } from "./review.mjs";

const usage = `maintenance:storage-repair --policy=A2 --user-id=ID
  --mode=verify|apply --manifest=/private/full.json --expected-plan-digest=SHA256
  --mode=status|resume --operation-id=UUID
apply and resume also require --expected-binding=SHA256 --confirm-user-id=ID
  --backup-reference=REF --confirm-restored-backup --confirm-maintenance-window
resume also requires the original --manifest and --expected-plan-digest.
Run all modes as the non-root service UID configured in STORAGE_REPAIR_APP_UID.
Set STORAGE_REPAIR_ROOT and DIAGNOSTICS_DATABASE_URL. Writes require STORAGE_REPAIR_DATABASE_URL.`;

export function parse(args) {
    const flags = new Map();
    for (const arg of args) {
        const match = /^--([a-z-]+)(?:=([^=\s]+))?$/.exec(arg);
        check(match && !flags.has(match[1]), "ARGUMENTS");
        flags.set(match[1], match[2] ?? true);
    }
    function take(name, pattern) {
        const v = flags.get(name);
        check(pattern ? typeof v === "string" && pattern.test(v) : v === true, "ARGUMENTS");
        flags.delete(name);
        return v;
    }
    const mode = take("mode", /^(verify|status|apply|resume)$/);
    take("policy", /^A2$/);
    const userId = Number(take("user-id", /^[1-9]\d{0,9}$/));
    check(userId <= 2147483647, "ARGUMENTS");
    const options = { mode, userId, write: mode === "apply" || mode === "resume" };
    const sha = /^[a-f0-9]{64}$/;
    if (mode !== "status") {
        options.manifest = take("manifest", /^\/.+/);
        options.digest = take("expected-plan-digest", sha);
    }
    if (mode === "status" || mode === "resume") options.id = take("operation-id", uuid);
    if (options.write) {
        options.binding = take("expected-binding", sha);
        options.backup = take("backup-reference", /^[a-zA-Z0-9][\w.-]{0,127}$/);
        check(take("confirm-user-id", /^\d+$/) === String(userId), "ARGUMENTS");
        take("confirm-restored-backup");
        take("confirm-maintenance-window");
    }
    check(!flags.size, "ARGUMENTS");
    return options;
}

const reason = e => e instanceof Stop ? e.message : "OPERATION_FAILED";
const summary = op => ({ operationId: op.id, userId: op.userId, appUid: op.appUid, phase: op.phase,
    digest: op.digest, binding: op.binding, before: op.before, after: op.after,
    corrections: op.corrections.length, copies: op.copies.length, failure: op.failure });

async function run(options, root, { reader, writer }) {
    const { mode, userId, digest, binding, backup, appUid } = options;
    const history = await operations(root);
    let op = history.find(item => item.id === options.id && item.userId === userId);
    if (mode === "status") {
        check(op && op.root === await directories(root), "NOT_FOUND");
        const { phase, ...record } = summary(op);
        return { ...record, recordedPhase: phase, marker: await inspectMarker(reader, op), readability: "NOT_CHECKED" };
    }
    const manifest = await privateJson(options.manifest);
    const fresh = prior => review(reader, root, userId, manifest, digest, appUid, prior);
    if (mode === "verify") return { result: "REVIEWED", ...summary(await fresh()) };
    const pending = history.filter(item => item.phase !== "VERIFIED");
    if (mode === "apply") {
        const previous = history.find(item => item.binding === binding && item.userId === userId);
        check(!pending.length, "UNRESOLVED_OPERATION");
        check(!previous, "USE_RESUME");
        const proposal = await fresh();
        check(proposal.binding === binding, "WRONG_TARGET");
        op = { ...proposal, id: randomUUID(), version: journalVersion, started: new Date().toISOString(), backup };
        check(!await transaction(writer, root, op));
        await save(root, op, "PREPARED", true);
    } else {
        check(op && op.appUid === appUid && op.digest === digest && op.binding === binding && op.backup === backup &&
            op.root === await directories(root) && pending.every(item => item === op), "RECOVERY_CONFLICT");
        check(manifest.planDigest === digest && planDigest(manifest) === digest, "INVALID_MANIFEST");
        await settleJournal(root, op);
    }
    if (op.phase === "VERIFIED") {
        check(await inspectMarker(reader, op) === "PRESENT", "MARKER_MISSING");
        try {
            for (const copy of op.copies) await verifyCopy(root, copy, appUid, true);
        } catch {
            return { operationId: op.id, failure: "COMMITTED_UNVERIFIED" };
        }
        return { result: "ALREADY_APPLIED", ...summary(op) };
    }
    let done = false, attempting = op.phase === "DB_COMMITTING" || op.failure === "COMMIT_INDETERMINATE";
    try {
        done = await transaction(writer, root, op);
        attempting = false;
        const already = done;
        if (!done) {
            check(!op.completed && !op.committed, "MARKER_MISSING");
            if (mode === "resume") await fresh(op);
            for (const copy of op.copies) await publish(root, op, copy);
            await save(root, op, "FILES_PUBLISHED");
            await fresh(op);
            await save(root, op, "DB_COMMITTING");
            attempting = true;
            try {
                done = await transaction(writer, root, op, true);
            } catch {
                // Even a client exception can mean COMMIT succeeded. Never replay here.
                done = await transaction(writer, root, op);
                attempting = false;
                check(done, "NOT_COMMITTED");
            }
        }
        op.committed = true;
        await save(root, op, "DB_COMMITTED");
        await postcheck(reader, root, op);
        check(await transaction(writer, root, op));
        op.completed ??= new Date().toISOString();
        op.failure = null;
        await save(root, op, "VERIFIED");
        return { result: already ? "ALREADY_APPLIED" : "VERIFIED", ...summary(op) };
    } catch (e) {
        if (reason(e) === "COMMITTED_UNVERIFIED") op.committed = true;
        op.failure = done || op.committed ? "COMMITTED_UNVERIFIED" :
            attempting ? "COMMIT_INDETERMINATE" : reason(e);
        try { await save(root, op, "NEEDS_REVIEW"); } catch {
            return { operationId: op.id, failure: op.failure, journal: "JOURNAL_SAVE_FAILED" };
        }
        return { ...summary(op), failure: op.failure };
    }
}

export async function execute(args, env) {
    delete process.env.DEBUG;
    delete process.env.RUST_LOG;
    const options = parse(args);
    options.appUid = runtimeUid(env.STORAGE_REPAIR_APP_UID);
    const urls = credentials(env, options.write);
    const root = env.STORAGE_REPAIR_ROOT;
    await directories(root);
    const task = () => run(options, root, urls);
    return options.write ? exclusive(root, task) : task();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--help") process.stdout.write(usage + "\n");
    else execute(args, process.env).then(result => {
        process.stdout.write(JSON.stringify(result) + "\n");
        process.exitCode = result.failure === "COMMITTED_UNVERIFIED" ? 4 : result.failure ? 3 : 0;
    }).catch(e => {
        console.error(reason(e));
        process.exitCode = 2;
    });
}
