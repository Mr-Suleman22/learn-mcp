import crypto from "node:crypto";
import type { TestProject } from "vitest/node";
import { withClient } from "../../src/db";
import { DEFAULT_MIGRATIONS_DIR, applyMigrations } from "../../scripts/migrate.mjs";
import { resolveTestConfig } from "../../scripts/db-env.mjs";
import { seedCompany } from "../../scripts/seed-company.mjs";
import { DEMO_ORG_ID } from "../../scripts/demo-data.mjs";
import { seedFixturesOnClient } from "../fixtures";

const API_BASE = "https://console.neon.tech/api/v2";
const BRANCH_NAME_PREFIX = "test-run-";

type NeonConfig = {
	apiKey: string;
	projectId: string;
	parentBranchId: string;
};

async function neonFetch(
	cfg: NeonConfig,
	method: string,
	pathname: string,
	body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
	const res = await fetch(`${API_BASE}${pathname}`, {
		method,
		headers: {
			Authorization: `Bearer ${cfg.apiKey}`,
			Accept: "application/json",
			...(body !== undefined ? { "Content-Type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	let data: Record<string, unknown> = {};
	if (text) {
		try {
			data = JSON.parse(text) as Record<string, unknown>;
		} catch {
			data = { message: text.slice(0, 200) };
		}
	}
	return { status: res.status, data };
}

function isReservedBranchName(name: string): boolean {
	return name === "main" || name === "dev" || name === "step-05";
}

async function deleteTestBranch(cfg: NeonConfig, branchId: string, branchName: string): Promise<void> {
	// Hard safety rail: only ever delete branches created by this harness.
	if (!branchName.startsWith(BRANCH_NAME_PREFIX) || branchName === "main" || branchName === "dev" || branchName === "step-05") {
		throw new Error(`Refusing to delete non-test branch "${branchName}" (${branchId}).`);
	}
	const { status } = await neonFetch(
		cfg,
		"DELETE",
		`/projects/${cfg.projectId}/branches/${branchId}`,
	);
	if (status >= 200 && status < 300) {
		console.log(`[test-db] Deleted throwaway Neon branch ${branchName} (${branchId}).`);
	} else if (status === 404 || status === 422) {
		console.log(`[test-db] Throwaway Neon branch ${branchName} (${branchId}) already gone.`);
	} else {
		console.error(
			`[test-db] WARNING: could not delete test branch ${branchName} (${branchId}), Neon API status ${status}. Delete it manually in the Neon console.`,
		);
	}
}

const STALE_BRANCH_MAX_AGE_MS = 60 * 60 * 1000;

async function cleanupStaleTestBranches(cfg: NeonConfig, projectName: string): Promise<void> {
	const { status, data } = await neonFetch(
		cfg,
		"GET",
		`/projects/${cfg.projectId}/branches?limit=200`,
	);
	if (status !== 200 || !Array.isArray(data.branches)) {
		console.warn(`[test-db] Could not list Neon branches for stale cleanup (status ${status}).`);
		return;
	}
	// Only clean branches owned by this project and older than an hour, so the two parallel
	// Vitest projects (and overlapping npm test runs) never delete each other's live branch.
	const safeProject = projectName.replace(/[^a-z0-9_-]/gi, "-").toLowerCase();
	const projectPrefix = `${BRANCH_NAME_PREFIX}${safeProject}-`;
	for (const b of data.branches as Array<{ id?: string; name?: string; created_at?: string }>) {
		if (!b.id || !b.name) continue;
		if (isReservedBranchName(b.name) || b.id === cfg.parentBranchId) continue;
		const createdMs = b.created_at ? Date.parse(b.created_at) : NaN;
		if (
			b.name.startsWith(projectPrefix) &&
			Number.isFinite(createdMs) &&
			Date.now() - createdMs > STALE_BRANCH_MAX_AGE_MS
		) {
			await deleteTestBranch(cfg, b.id, b.name);
		}
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function createTestBranch(cfg: NeonConfig, projectName: string) {
	const safeProject = projectName.replace(/[^a-z0-9_-]/gi, "-").toLowerCase();
	const name = `${BRANCH_NAME_PREFIX}${safeProject}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
	const parentId = cfg.parentBranchId;

	const makeBody = (includeExpiry: boolean) => ({
		branch: {
			name,
			parent_id: parentId,
			...(includeExpiry
				? { expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() }
				: {}),
		},
		endpoints: [{ type: "read_write" }],
	});

	let created = await neonFetch(
		cfg,
		"POST",
		`/projects/${cfg.projectId}/branches`,
		makeBody(true),
	);
	if (created.status >= 400 && created.status < 500) {
		// expires_at is an Early Access field on some plans — fall back to explicit teardown only.
		created = await neonFetch(
			cfg,
			"POST",
			`/projects/${cfg.projectId}/branches`,
			makeBody(false),
		);
	}
	if (created.status < 200 || created.status >= 300) {
		throw new Error(
			`Neon branch creation failed (HTTP ${created.status}): ${String(created.data.message ?? created.data.error ?? "unknown error")}`,
		);
	}

	const branch = created.data.branch as { id?: string; name?: string } | undefined;
	const endpoints = created.data.endpoints as Array<{ id?: string }> | undefined;
	const branchId = branch?.id;
	const endpointId = endpoints?.[0]?.id;
	if (!branchId || !branch.name || !branch.name.startsWith(BRANCH_NAME_PREFIX) || branchId === parentId) {
		throw new Error("Neon branch creation returned an unexpected branch identity; aborting for safety.");
	}

	try {
		if (!endpointId) {
			throw new Error("Neon branch was created without a read_write endpoint.");
		}
		// Wait for the compute endpoint to become active.
		const deadline = Date.now() + 120_000;
		let active = false;
		while (Date.now() < deadline) {
			const ep = await neonFetch(
				cfg,
				"GET",
				`/projects/${cfg.projectId}/endpoints/${endpointId}`,
			);
			const endpointObj = ep.data.endpoint as { current_state?: string } | undefined;
			if (ep.status === 200 && endpointObj?.current_state === "active") {
				active = true;
				break;
			}
			await sleep(2000);
		}
		if (!active) {
			throw new Error(`Timed out waiting for Neon endpoint ${endpointId} to become active.`);
		}

		// Discover database and role names on this new branch rather than hard-coding defaults.
		let databaseName = "neondb";
		let roleName = "neondb_owner";
		const dbs = await neonFetch(
			cfg,
			"GET",
			`/projects/${cfg.projectId}/branches/${branchId}/databases`,
		);
		if (dbs.status === 200 && Array.isArray(dbs.data.databases) && dbs.data.databases.length > 0) {
			const first = dbs.data.databases[0] as { name?: string };
			if (first.name) databaseName = first.name;
		}
		const roles = await neonFetch(
			cfg,
			"GET",
			`/projects/${cfg.projectId}/branches/${branchId}/roles`,
		);
		if (roles.status === 200 && Array.isArray(roles.data.roles) && roles.data.roles.length > 0) {
			const roleObjs = roles.data.roles as Array<{ name?: string }>;
			const owner = roleObjs.find((r) => r.name === roleName) ?? roleObjs[0];
			if (owner?.name) roleName = owner.name;
		}

		// Only ever call connection_uri on the freshly created throwaway branch:
		// Neon resets that role's password on connection_uri calls. Using -pooler (pooled=true)
		// in the worker project mirrors the Worker's real runtime URL.
		const usePooler = projectName === "worker";
		const conn = await neonFetch(
			cfg,
			"GET",
			`/projects/${cfg.projectId}/connection_uri?branch_id=${encodeURIComponent(branchId)}&database_name=${encodeURIComponent(databaseName)}&role_name=${encodeURIComponent(roleName)}&pooled=${usePooler ? "true" : "false"}`,
		);
		const uri = conn.data.uri as string | undefined;
		if (conn.status !== 200 || !uri || !uri.startsWith("postgres")) {
			throw new Error(`Could not obtain test connection string (HTTP ${conn.status}).`);
		}

		// Apply migrations and seed demo + fixture companies on this throwaway branch only.
		await withClient(uri, async (client) => {
			const result = await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			console.log(
				`[test-db] Branch ${branch.name} ready: applied [${result.applied.join(", ")}], skipped [${result.skipped.join(", ")}].`,
			);
			await seedCompany(client, DEMO_ORG_ID);
			await seedFixturesOnClient(client);
		}, "test-global-setup");

		return { branchId, branchName: branch.name, uri };
	} catch (setupError) {
		await deleteTestBranch(cfg, branchId, branch.name).catch((cleanupErr) => {
			console.error(
				`[test-db] Cleanup after failed setup also failed for ${branch.name}: ${
					cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
				}`,
			);
		});
		throw setupError;
	}
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	const cfg = resolveTestConfig() as NeonConfig;
	const projectName = project.name || "run";
	await cleanupStaleTestBranches(cfg, projectName);
	const created = await createTestBranch(cfg, projectName);

	project.provide("testDatabaseUrl", created.uri);
	process.env.TEST_DATABASE_URL = created.uri;

	return async () => {
		await deleteTestBranch(cfg, created.branchId, created.branchName);
	};
}
