import { type Computer, compute } from "../../apps/agent/computer";
import type { Fixture } from "../../apps/agent/fixture";
import { digest } from "../../packages/sandbox";
import { authorizedExpiry } from "./catalog";

export interface ComputerResult {
	text: string;
	sha256: string;
}

export interface ArtifactRef {
	revisionId: string;
	sha256: string;
}

export async function provision({ db, execution: e }: Fixture) {
	await db`insert into identity_source(person_id,workspace_id,goal_id,source_id)
values(${e.personId},${e.workspaceId},${e.goalId},'files')`;
	const [row] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),'session'
from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
where a.person_id=${e.personId} and a.workspace_id=${e.workspaceId}
and a.goal_id=${e.goalId} and s.source_id='files'
returning execution_id,grant_revision`;
	await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
values(${row.execution_id},${e.personId},${e.agentId},${e.agentRevision})`;
	return {
		...e,
		executionId: row.execution_id,
		sourceId: "files",
		grantRevision: row.grant_revision,
	};
}

export async function withdrawFiles({ db, execution: e }: Fixture) {
	await db`update identity_source set active=false
        where person_id=${e.personId} and workspace_id=${e.workspaceId}
        and goal_id=${e.goalId} and source_id='files'`;
}

export const ARTIFACT_PATH = "artifacts/itinerary-digest.txt";
const NL = String.fromCharCode(10);
const DIGEST = /^[a-f0-9]{64}$/;
const SURROGATE = /[\uD800-\uDFFF]/u;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Runs inside the isolated container as UID 65534 with --network=none and fresh tmpfs mounts.
const ARTIFACT_CODE = [
	"set -euo pipefail",
	'test "$(id -u)" = 65534',
	"test ! -e /sys/class/net/eth0",
	"test ! -e /scratch/ephemeral-work",
	"printf '%s' ephemeral >/scratch/ephemeral-work",
	`/usr/bin/python3 -IS -c 'import hashlib, pathlib; raw = pathlib.Path("/input/0").read_bytes(); body = raw.decode("utf-8"); out = chr(10).join(["mirla-artifact/1", f"source_sha256={hashlib.sha256(raw).hexdigest()}", f"source_bytes={len(raw)}", "---", body]).encode("utf-8"); pathlib.Path("/scratch/artifact.out").write_bytes(out); pathlib.Path("/stage/0").write_bytes(out)'`,
].join(NL);

function isCleanText(value: unknown): value is string {
	return (
		typeof value === "string" && !value.includes("\0") && !SURROGATE.test(value)
	);
}

function assertComputerResult(value: unknown): ComputerResult {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		!("text" in value) ||
		!("sha256" in value)
	)
		throw Error("Invalid artifact result");
	const { text, sha256 } = value;
	if (!isCleanText(text) || typeof sha256 !== "string" || !DIGEST.test(sha256))
		throw Error("Invalid artifact result");
	return { text, sha256 };
}

export async function requireAuthority(f: Fixture): Promise<void> {
	const authority = await f.identity.recheck(f.execution);
	if (authorizedExpiry(authority, Date.now) === null)
		throw Error("Authorization withdrawn");
}

export function expectedArtifact(source: Uint8Array): ComputerResult {
	if (!(source instanceof Uint8Array))
		throw Error("Invalid artifact source bytes");
	const bytes = Buffer.from(source);
	const body = UTF8.decode(bytes);
	if (body.includes("\0")) throw Error("Invalid artifact source bytes");
	const text = [
		"mirla-artifact/1",
		`source_sha256=${digest(bytes)}`,
		`source_bytes=${bytes.byteLength}`,
		"---",
		body,
	].join(NL);
	return { text, sha256: digest(text) };
}

export function artifactInput(f: Fixture): string {
	return JSON.stringify({
		code: ARTIFACT_CODE,
		inputs: [{ revisionId: f.revisionId, sha256: f.sha256 }],
	});
}

export async function publishAndVerify(
	f: Fixture,
	result: ComputerResult,
	check?: () => Promise<void>,
	onStaged?: (artifact: ArtifactRef) => void,
): Promise<ArtifactRef> {
	const verified = assertComputerResult(result);
	const outputBytes = Buffer.from(verified.text, "utf8");
	if (digest(outputBytes) !== verified.sha256)
		throw Error("Artifact digest mismatch");

	await requireAuthority(f);

	const original = await f.workspace.export(f.execution, f.revisionId);
	if (
		original.revisionId !== f.revisionId ||
		!(original.content instanceof Uint8Array) ||
		original.size !== original.content.byteLength ||
		original.digest !== f.sha256 ||
		digest(original.content) !== f.sha256
	)
		throw Error("Source revision integrity mismatch");

	const expected = expectedArtifact(original.content);
	if (expected.sha256 === f.sha256)
		throw Error("Artifact output must differ from source");
	if (verified.sha256 !== expected.sha256 || verified.text !== expected.text)
		throw Error("Artifact output mismatch");

	const history = await f.workspace.history(
		f.execution,
		f.projectId,
		ARTIFACT_PATH,
	);
	const head = history.find(
		(row) =>
			row.path === ARTIFACT_PATH && row.current && row.publishedAt !== null,
	);

	await check?.();
	const { revisionId, ...staged } = await f.workspace.stage(f.execution, {
		projectId: f.projectId,
		baseId: head?.revisionId ?? null,
		path: ARTIFACT_PATH,
		content: outputBytes,
		provenance: {
			inputs: [f.revisionId],
			procedure: "isolated-docker-artifact/1",
			assumptions: ["Pinned UTF-8 workspace input revision"],
			limitations: ["Ephemeral working mount discarded after execution"],
		},
	});
	if (
		typeof revisionId !== "string" ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
			revisionId,
		) ||
		revisionId === f.revisionId ||
		history.some((row) => row.revisionId === revisionId) ||
		staged.projectId !== f.projectId ||
		staged.path !== ARTIFACT_PATH ||
		staged.baseId !== (head?.revisionId ?? null) ||
		staged.size !== outputBytes.byteLength ||
		!Array.isArray(staged.provenance?.inputs) ||
		staged.provenance.inputs.length !== 1 ||
		staged.provenance.inputs[0] !== f.revisionId ||
		staged.digest !== expected.sha256
	)
		throw Error("Staged artifact mismatch");

	await check?.();
	// A lost acknowledgment leaves publication uncertain. Recovery checks history and bytes.
	onStaged?.({ revisionId, sha256: expected.sha256 });
	const status = await f.workspace.publish(f.execution, revisionId);
	if (status !== "published") throw Error(`Artifact publish failed: ${status}`);

	await check?.();
	const reopened = await f.workspace.export(f.execution, revisionId);
	if (
		reopened.revisionId !== revisionId ||
		reopened.revisionId === f.revisionId ||
		reopened.path !== ARTIFACT_PATH ||
		!(reopened.content instanceof Uint8Array) ||
		reopened.size !== outputBytes.byteLength ||
		reopened.content.byteLength !== outputBytes.byteLength ||
		Buffer.compare(Buffer.from(reopened.content), outputBytes) !== 0 ||
		reopened.digest !== expected.sha256 ||
		digest(reopened.content) !== expected.sha256 ||
		reopened.digest === f.sha256
	)
		throw Error("Reopened artifact verification failed");

	return { revisionId: reopened.revisionId, sha256: reopened.digest };
}

export async function runArtifact(
	f: Fixture,
	computer: Computer,
	check: (phase: "compute" | "release") => Promise<void> = () =>
		requireAuthority(f),
): Promise<ComputerResult> {
	const result = assertComputerResult(
		await compute(computer, f.workspace, f.execution, artifactInput(f), () =>
			check("compute"),
		),
	);
	await check("release");
	return result;
}
