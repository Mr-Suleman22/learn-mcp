import { randomBytes } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import { normalizeDatabaseUrl } from "../../src/db";

const { Client } = pg;

export function getRunDatabaseUrl(): string {
	const url = inject("testDatabaseUrl");
	if (!url) {
		throw new Error("testDatabaseUrl was not provided by globalSetup.");
	}
	return url;
}

export async function connectClient(connectionString?: string): Promise<pg.Client> {
	const client = new Client({
		connectionString: normalizeDatabaseUrl(connectionString ?? getRunDatabaseUrl()),
		connectionTimeoutMillis: 15_000,
		query_timeout: 30_000,
	});
	client.on("error", (error: Error) => {
		console.error(`[db-test] idle client error: ${error.message}`);
	});
	await client.connect();
	return client;
}

// Creates a completely separate Postgres database on the run-owned Neon branch so each test
// file can migrate, seed, alter and roll back freely without racing other parallel test files,
// and always drops it afterwards. Requires a non-pooler URL (node-db project uses direct host).
export async function withScratchDatabase<T>(
	fn: (scratch: { databaseUrl: string; client: pg.Client }) => Promise<T>,
): Promise<T> {
	const adminUrl = getRunDatabaseUrl();
	const admin = await connectClient(adminUrl);
	const dbName = `t_${randomBytes(8).toString("hex")}`;
	let created = false;
	let scratchClient: pg.Client | null = null;
	try {
		await admin.query(`CREATE DATABASE "${dbName}"`);
		created = true;

		const url = new URL(normalizeDatabaseUrl(adminUrl));
		url.pathname = `/${dbName}`;
		const databaseUrl = url.toString();

		scratchClient = new Client({
			connectionString: databaseUrl,
			connectionTimeoutMillis: 15_000,
			query_timeout: 30_000,
		});
		scratchClient.on("error", (error: Error) => {
			console.error(`[db-test] scratch client error: ${error.message}`);
		});
		await scratchClient.connect();
		return await fn({ databaseUrl, client: scratchClient });
	} finally {
		if (scratchClient) {
			await scratchClient.end().catch(() => {});
		}
		if (created) {
			await admin
				.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
				.catch((error: unknown) => {
					console.error(
						`[db-test] Warning: failed to drop scratch database ${dbName}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				});
		}
		await admin.end().catch(() => {});
	}
}

export async function expectSqlState(
	promise: Promise<unknown>,
	code: string,
): Promise<void> {
	try {
		await promise;
	} catch (error) {
		const sqlState = (error as { code?: string } | null)?.code;
		if (sqlState !== code) {
			throw new Error(
				`Expected SQLSTATE ${code}, got ${sqlState ?? "none"}: ${
					error instanceof Error ? error.message : String(error)
				}`,
				{ cause: error },
			);
		}
		return;
	}
	throw new Error(`Expected query to fail with SQLSTATE ${code}, but it succeeded.`);
}
