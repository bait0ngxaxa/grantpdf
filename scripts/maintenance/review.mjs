import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withReader } from "../diagnostics/reader.mjs";
import { buildPlan, planDigest, renderPlan } from "../diagnostics/filePlan.mjs";
import { collectPlanEvidence, checksum } from "../diagnostics/repairSources.mjs";
import { digest, metadata } from "../diagnostics/storage.mjs";
import { snapshot, target, relative, validateRelations, operationPost, inspectMarker } from "./database.mjs";
import { check, hash, capacity, journal, directories, verifyFile, verifyCopy } from "./files.mjs";

export function validateManifest(manifest, expected) {
    check(manifest?.schemaVersion === 3 && manifest.plannerVersion === "3.0.0" &&
        manifest.policy === "FILE_INTEGRITY_V1" && manifest.complete === true && !("policyStatus" in manifest) &&
        manifest.requestedUserId === null &&
        manifest.planDigest === expected && planDigest(manifest) === expected &&
        typeof manifest.generatedAt === "string" && new Date(manifest.generatedAt).toISOString() === manifest.generatedAt,
        "INVALID_MANIFEST");
}

export function validate(manifest, expected, fresh) {
    validateManifest(manifest, expected);
    // Exact structural equality to a newly generated full private report is the
    // allowlist. Includes nulls, array order, evidence, groups and every action.
    check(fresh.complete && fresh.globalUnattributedCount === 0 && fresh.globalBlockingReasons.length === 0 &&
        fresh.requestedUserId === null && fresh.planDigest === expected &&
        isDeepStrictEqual({ ...manifest, generatedAt: fresh.generatedAt }, fresh));
}

export function admit(plan, userId) {
    check(plan.complete && plan.requestedUserId === null && plan.globalUnattributedCount === 0 &&
        plan.globalBlockingReasons.length === 0 && plan.status === "REVIEWABLE_FILE_INTEGRITY_PROPOSAL", "NOT_ELIGIBLE");
    const account = plan.accounts.find(a => a.userId === userId);
    check(account?.accountStatus === "active" && account.status === plan.status && !account.blockingReasons.length &&
        account.references.some(r => r.action !== "NO_CHANGE") &&
        account.references.every(r => ["NO_CHANGE", "CORRECT_PRIMARY_METADATA", "CREATE_INDEPENDENT_COPY"].includes(r.action)),
        "NOT_ELIGIBLE");
    return account;
}

async function inspect(reader, root, operation, manifest) {
    const controller = new AbortController();
    const result = await withReader(reader, controller.signal, async read => {
        const database = await target(read);
        const state = await snapshot(read);
        const evidence = await collectPlanEvidence(read, { root, integrity: true, batchSize: 100, concurrency: 2 }, controller.signal);
        check(hash(state) === hash(await snapshot(read)) && database === await target(read));
        const own = new Set(operation?.copies.map(c => digest(c.path)));
        evidence.unreferenced = evidence.unreferenced.filter(f => !own.has(f.key));
        const orphans = hash(evidence.unreferenced.map(f => [f.key, f.size, f.changedAt, f.links]).sort());
        const plan = JSON.parse(renderPlan(buildPlan(evidence, { output: "manifest" })));
        // Age alone can move an existing orphan across PR7's recent cutoff
        // while an interrupted operation is awaiting recovery.
        if (operation && operation.orphans === orphans && plan.complete) {
            plan.orphanCandidates = manifest.orphanCandidates;
            plan.recentUnreferencedCount = manifest.recentUnreferencedCount;
            plan.planDigest = planDigest(plan);
        }
        return { database, state, plan, orphans };
    }, () => controller.abort());
    controller.signal.throwIfAborted();
    return result;
}

export async function review(reader, root, userId, manifest, expected, appUid, prior) {
    const rootId = await directories(root);
    const { database, state, plan, orphans } = await inspect(reader, root, prior, manifest);
    validate(manifest, expected, plan);
    const account = admit(plan, userId);
    const pre = hash(state);
    const files = new Map(state.files.map(f => [f.id, f]));
    const attachments = new Map(state.attachments.map(a => [a.id, a]));
    const occupied = new Map();
    for (const row of [...state.files, ...state.attachments]) {
        const path = relative(row.storagePath ?? row.filePath);
        occupied.set(path, (occupied.get(path) ?? 0) + 1);
    }
    const sources = new Map(), copies = [], corrections = [];
    const signal = new AbortController().signal;
    for (const r of account.references) {
        if (r.before.state === "deleted" && r.action === "NO_CHANGE") continue;
        const primary = r.kind === "PRIMARY";
        const row = primary ? files.get(r.id) : attachments.get(r.id);
        const original = primary ? row.storagePath : row.filePath;
        const path = relative(original);
        check(r.id > 0 && r.before.state === "active" && r.before.userId === userId &&
            r.before.pathSha256 === digest(path) && r.source.links === 1 &&
            BigInt(r.source.physicalBytes) > 0n && r.after.metadataBytes === r.source.physicalBytes);
        if (!sources.has(path)) {
            const sha = r.source.contentSha256 ?? await checksum(root, { path, ...await metadata(root, path) }, signal);
            sources.set(path, { path, sha, identity: r.source.deviceInode, size: r.source.physicalBytes,
                ctime: r.source.ctimeNs, mtime: r.source.mtimeNs });
        }
        const source = sources.get(path);
        check(source.identity === r.source.deviceInode && source.size === r.source.physicalBytes);
        if (r.action === "NO_CHANGE") continue;
        check(source.sha && source.sha === r.source.contentSha256);
        if (r.action === "CORRECT_PRIMARY_METADATA") {
            check(primary && row.bytes === "0" && row.userId === userId);
            corrections.push({ id: r.id, original, size: source.size });
            row.bytes = source.size;
        } else {
            const parent = files.get(row.userFileId), main = files.get(r.after.sourcePrimaryId);
            check(!primary && r.action === "CREATE_INDEPENDENT_COPY" &&
                parent.userId === userId && main.userId === userId && parent.projectId !== null &&
                parent.projectId === main.projectId && relative(main.storagePath) === path &&
                main.deletion_status === "active" && occupied.get(path) === 2 && String(row.fileSize) === source.size);
            const token = prior?.copies.find(c => c.id === r.id)?.token ?? randomUUID();
            const ext = extname(path).toLowerCase();
            const dest = "attachments/repair_" + token + (/^\.[a-z0-9]{1,16}$/.test(ext) ? ext : "");
            check(!occupied.has(dest));
            occupied.set(dest, 1);
            if (!prior) check((await metadata(root, dest)).error === "missing", "DESTINATION_CONFLICT");
            copies.push({ id: r.id, sourceId: main.id, parent: parent.id, original, token, source: path,
                path: dest, size: source.size, sha: source.sha });
            row.filePath = "storage/" + dest;
        }
    }
    for (const source of sources.values()) await verifyFile(root, source, false);
    validateRelations(state, userId);
    check(corrections.length || copies.length);
    if (!prior && copies.length) await capacity(journal(root), BigInt(account.additionalCopyBytes));
    const binding = hash([database, rootId, appUid, userId, expected, pre, orphans, [...sources.values()]]);
    const proposal = { userId, appUid, policy: plan.policy, digest: expected, binding, database, root: rootId,
        pre, post: hash(state), operationPost: operationPost(state, { userId, corrections, copies }),
        orphans, corrections, copies, sources: [...sources.values()] };
    if (prior) {
        check(prior.operationPost === proposal.operationPost && prior.binding === binding &&
            prior.post === proposal.post && prior.copies.length === copies.length &&
            isDeepStrictEqual(prior.corrections, corrections));
        for (const [i, copy] of copies.entries())
            for (const [key, value] of Object.entries(copy)) check(prior.copies[i][key] === value);
    }
    return proposal;
}

// A historical success does not freeze the global inventory. Check the affected
// rows on both sides of hashing, using only diagnostic credentials.
export async function recheckVerified(reader, root, op) {
    const controller = new AbortController();
    await withReader(reader, controller.signal, async read => {
        const checkRows = async () => {
            check(await target(read) === op.database && await directories(root) === op.root);
            check(operationPost(await snapshot(read), op) === op.operationPost);
        };
        await checkRows();
        const sources = new Map(op.sources.map(s => [s.path, s]));
        const paths = new Set(op.corrections.map(c => relative(c.original)));
        for (const copy of op.copies) {
            paths.add(copy.source);
            check(copy.identity !== sources.get(copy.source)?.identity);
            await verifyCopy(root, copy, op.appUid, true);
        }
        for (const path of paths) await verifyFile(root, sources.get(path), true);
        await checkRows();
    }, () => controller.abort());
    controller.signal.throwIfAborted();
    check(await inspectMarker(reader, op) === "PRESENT");
}

export async function postcheck(reader, root, op) {
    const { database, state, plan, orphans } = await inspect(reader, root);
    check(database === op.database && hash(state) === op.post && orphans === op.orphans &&
        await directories(root) === op.root);
    validateRelations(state, op.userId);
    check(operationPost(state, op) === op.operationPost);
    const account = plan.accounts?.find(a => a.userId === op.userId);
    check(plan.complete && account?.status === "NO_CHANGE" &&
        account.references.every(r => r.action === "NO_CHANGE" && !plan.groups.some(g => g.pathSha256 === r.before.pathSha256)));
    for (const file of op.sources) await verifyFile(root, file, true);
    for (const copy of op.copies) await verifyCopy(root, copy, op.appUid, true);
}
