import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withReader } from "../diagnostics/reader.mjs";
import { buildPlan, planDigest, renderPlan } from "../diagnostics/repairPlan.mjs";
import { collectPlanEvidence, checksum } from "../diagnostics/repairSources.mjs";
import { digest, metadata } from "../diagnostics/storage.mjs";
import { snapshot, target, relative, usage } from "./database.mjs";
import { check, hash, directories, verifyFile, verifyCopy } from "./files.mjs";

export function validate(manifest, expected, fresh) {
    check(manifest?.planDigest === expected && planDigest(manifest) === expected &&
        typeof manifest.generatedAt === "string" && new Date(manifest.generatedAt).toISOString() === manifest.generatedAt,
        "INVALID_MANIFEST");
    // Exact structural equality to a newly generated full private report is the
    // allowlist. Includes nulls, array order, evidence, groups and every action.
    check(fresh.complete && !fresh.globalUnattributedCount && !fresh.blockedAccounts &&
        fresh.requestedUserId === null && fresh.planDigest === expected &&
        isDeepStrictEqual({ ...manifest, generatedAt: fresh.generatedAt }, fresh));
}

async function inspect(reader, root, operation, manifest) {
    const controller = new AbortController();
    const result = await withReader(reader, controller.signal, async read => {
        const database = await target(read);
        const state = await snapshot(read);
        const evidence = await collectPlanEvidence(read, { root, batchSize: 100, concurrency: 2 }, controller.signal);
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
    const account = plan.accounts.find(a => a.userId === userId);
    check(account?.status === "REVIEWABLE_A2_PROPOSAL" && account.action === "RECALCULATE_ACCOUNT_QUOTA",
        "NOT_ELIGIBLE");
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
            check(!primary && r.action === "COPY_ATTACHMENT_TO_INDEPENDENT_PATH" &&
                parent.userId === userId && main.userId === userId && parent.projectId !== null &&
                parent.projectId === main.projectId && relative(main.storagePath) === path &&
                main.deletion_status === "active" && occupied.get(path) === 2 && String(row.fileSize) === source.size);
            const token = prior?.copies.find(c => c.id === r.id)?.token ?? randomUUID();
            const ext = extname(path).toLowerCase();
            const dest = "attachments/repair_" + token + (/^\.[a-z0-9]{1,16}$/.test(ext) ? ext : "");
            check(!occupied.has(dest));
            occupied.set(dest, 1);
            if (!prior) check((await metadata(root, dest)).error === "missing", "DESTINATION_CONFLICT");
            copies.push({ id: r.id, parent: parent.id, original, token, source: path,
                path: dest, size: source.size, sha: source.sha });
            row.filePath = "storage/" + dest;
        }
    }
    for (const source of sources.values()) await verifyFile(root, source, false);
    const user = state.users.find(u => u.id === userId);
    const before = user.quota, after = usage(state, userId);
    check(before === account.quota.recordedBytes && after === account.quota.proposedRecordedBytes &&
        (before !== after || corrections.length || copies.length));
    user.quota = after;
    const binding = hash([database, rootId, appUid, userId, expected, pre, orphans, [...sources.values()]]);
    const proposal = { userId, appUid, policy: plan.policy, digest: expected, binding, database, root: rootId,
        before, after, pre, post: hash(state), orphans, corrections, copies, sources: [...sources.values()] };
    if (prior) {
        check(prior.binding === binding && prior.post === proposal.post && prior.copies.length === copies.length &&
            isDeepStrictEqual(prior.corrections, corrections));
        for (const [i, copy] of copies.entries())
            for (const [key, value] of Object.entries(copy)) check(prior.copies[i][key] === value);
    }
    return proposal;
}

export async function postcheck(reader, root, op) {
    const { database, state, plan, orphans } = await inspect(reader, root);
    check(database === op.database && hash(state) === op.post && orphans === op.orphans &&
        await directories(root) === op.root && usage(state, op.userId) === op.after);
    const account = plan.accounts?.find(a => a.userId === op.userId);
    check(plan.complete && account?.status === "NO_CHANGE" && account.quota.logicalBytes === op.after &&
        account.quota.recordedBytes === op.after &&
        account.references.every(r => r.action === "NO_CHANGE" && !plan.groups.some(g => g.pathSha256 === r.before.pathSha256)));
    for (const file of op.sources) await verifyFile(root, file, true);
    for (const copy of op.copies) await verifyCopy(root, copy, op.appUid, true);
}
