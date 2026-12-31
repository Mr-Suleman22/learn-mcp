import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describeDatabaseTarget, normalizeDatabaseUrl } from "../src/db.ts";
import { resolveMigrationDatabaseUrl } from "./db-env.mjs";

const { Client } = pg;
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_DIR = path.resolve(HERE, "../db/migrations");

// Transaction-scoped advisory lock key: held from BEGIN to COMMIT, so even through a
// transaction-mode pooler (PgBouncer) every statement stays on one pinned backend connection.
export const MIGRATION_LOCK_KEY = 74219005;

const FILENAME_PATTERN = /^(\d{3})_[a-z0-9_]+\.sql$/;

export function listMigrations(dir = DEFAULT_MIGRATIONS_DIR) {
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	const migrations = [];
	const seenNumbers = new Map();

	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (entry.name.startsWith(".")) continue;
		if (!entry.name.endsWith(".sql")) continue;
		const match = FILENAME_PATTERN.exec(entry.name);
		if (!match) {
			throw new Error(
				`Invalid migration filename "${entry.name}". Expected NNN_description.sql (for example 005_add_index.sql) with lowercase letters, digits and underscores.`,
			);
		}
		const num = Number(match[1]);
		if (num <= 0) {
			throw new Error(`Migration number must be 001 or higher in "${entry.name}".`);
		}
		if (seenNumbers.has(num)) {
			throw new Error(
				`Duplicate migration number ${String(num).padStart(3, "0")}: "${seenNumbers.get(num)}" and "${entry.name}".`,
			);
		}
		seenNumbers.set(num, entry.name);
		const fullPath = path.join(dir, entry.name);
		const sql = fs.readFileSync(fullPath, "utf8");
		if (!sql.trim()) {
			throw new Error(`Migration "${entry.name}" is empty.`);
		}
		const checksum = crypto.createHash("sha256").update(sql, "utf8").digest("hex");
		migrations.push({ filename: entry.name, number: num, fullPath, sql, checksum });
	}

	migrations.sort((a, b) => a.number - b.number);
	return migrations;
}

export async function applyMigrations(client, dir = DEFAULT_MIGRATIONS_DIR) {
	// Validate every file (names, duplicates, non-empty) before touching the database.
	const migrations = listMigrations(dir);
	const applied = [];
	const skipped = [];

	await client.query("BEGIN");
	try {
		await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
		await client.query(
			`CREATE TABLE IF NOT EXISTS public.schema_migrations (
				filename text PRIMARY KEY,
				checksum text NOT NULL,
				applied_at timestamptz NOT NULL DEFAULT now()
			)`,
		);
		const { rows } = await client.query(
			"SELECT filename, checksum FROM public.schema_migrations",
		);
		const appliedByName = new Map(rows.map((r) => [r.filename, r.checksum]));

		for (const migration of migrations) {
			if (appliedByName.has(migration.filename)) {
				const recorded = appliedByName.get(migration.filename);
				if (recorded !== migration.checksum) {
					throw new Error(
						`Migration "${migration.filename}" was already applied, but its contents changed (checksum mismatch). ` +
							"Never edit an applied migration; add a new numbered migration file instead.",
					);
				}
				skipped.push(migration.filename);
				continue;
			}

			const savepoint = `migration_${migration.number}`;
			await client.query(`SAVEPOINT ${savepoint}`);
			try {
				// No values array -> pg uses simple query protocol, which runs multi-statement SQL files.
				await client.query(migration.sql);
				await client.query(
					"INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
					[migration.filename, migration.checksum],
				);
				await client.query(`RELEASE SAVEPOINT ${savepoint}`);
			} catch (fileError) {
				await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {});
				await client.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => {});
				const reason = fileError instanceof Error ? fileError.message : String(fileError);
				throw new Error(
					`Migration "${migration.filename}" failed and its statements were rolled back: ${reason}`,
					{ cause: fileError },
				);
			}
			applied.push(migration.filename);
		}

		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	}

	return { applied, skipped };
}

export async function runMigrations({ databaseUrl, dir = DEFAULT_MIGRATIONS_DIR } = {}) {
	const url = databaseUrl ?? resolveMigrationDatabaseUrl();
	const client = new Client({ connectionString: normalizeDatabaseUrl(url) });
	client.on("error", (error) => {
		console.error(`[db:migrate] database client error: ${error.message}`);
	});
	await client.connect();
	try {
		const result = await applyMigrations(client, dir);
		return { target: describeDatabaseTarget(url), ...result };
	} finally {
		await client.end().catch(() => {});
	}
}

function parseCliArgs(argv) {
	const args = { dir: DEFAULT_MIGRATIONS_DIR };
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--dir") {
			if (!argv[i + 1]) throw new Error("--dir requires a directory path.");
			args.dir = path.resolve(argv[i + 1]);
			i += 1;
		} else {
			throw new Error(`Unknown argument "${argv[i]}". Supported option: --dir <path>.`);
		}
	}
	return args;
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	try {
		const options = parseCliArgs(process.argv.slice(2));
		const result = await runMigrations(options);
		console.log(`Target database: ${result.target}`);
		if (result.applied.length === 0) {
			console.log("No new migrations to apply (database is up to date).");
		} else {
			for (const name of result.applied) console.log(`Applied: ${name}`);
		}
		if (result.skipped.length > 0) {
			console.log(`Already applied (skipped): ${result.skipped.join(", ")}`);
		}
	} catch (error) {
		console.error(`Migration failed: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
