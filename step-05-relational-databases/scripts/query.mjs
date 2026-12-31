import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { normalizeDatabaseUrl, describeDatabaseTarget } from "../src/db.ts";
import { resolveMigrationDatabaseUrl } from "./db-env.mjs";

const { Client } = pg;

// Local-only query helper for prompt 4's anomaly demonstrations (never imported by the Worker).
// Runs inside a transaction and ROLLS BACK by default, so UPDATE/DELETE/INSERT demos on staging
// never permanently change staging.flat_sales (which compare_designs still needs).
export async function runQuery(sql, { commit = false } = {}, databaseUrl = resolveMigrationDatabaseUrl()) {
	const client = new Client({ connectionString: normalizeDatabaseUrl(databaseUrl) });
	client.on("error", (error) => {
		console.error(`[query] database client error: ${error.message}`);
	});
	await client.connect();
	try {
		await client.query("BEGIN");
		try {
			const result = await client.query(sql);
			await client.query(commit ? "COMMIT" : "ROLLBACK");
			return { target: describeDatabaseTarget(databaseUrl), committed: commit, results: Array.isArray(result) ? result : [result] };
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	} finally {
		await client.end().catch(() => {});
	}
}

function parseArgs(argv) {
	const commit = argv.includes("--commit");
	const sql = argv.filter((a) => a !== "--commit").join(" ").trim();
	if (!sql) {
		throw new Error('Usage: node scripts/query.mjs [--commit] "<SQL>" (default is ROLLBACK so demos never mutate dev)');
	}
	return { sql, commit };
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	try {
		const { sql, commit } = parseArgs(process.argv.slice(2));
		const out = await runQuery(sql, { commit });
		console.log(`Target: ${out.target} | transaction: ${out.committed ? "COMMITTED" : "ROLLED BACK (pass --commit to persist)"}`);
		out.results.forEach((r, i) => {
			if (r.rows && r.rows.length > 0) {
				console.log(`\nResult ${i + 1} (${r.rows.length} row(s)):`);
				console.table(r.rows);
			} else {
				console.log(`\nResult ${i + 1}: ${r.command ?? "OK"}, rowCount=${r.rowCount ?? 0}`);
			}
		});
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? ` (SQLSTATE ${error.code})` : "";
		console.error(`Query failed${code}: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
