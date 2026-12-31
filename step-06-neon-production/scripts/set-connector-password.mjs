import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describeDatabaseTarget, normalizeDatabaseUrl } from "../src/db.ts";
import { loadEnvFileIntoProcess, resolveMigrationDatabaseUrl } from "./db-env.mjs";

const { Client } = pg;
const ROLE_NAME = "learn_mcp_step06_connector";

function resolveConnectorPassword(cwd = process.cwd()) {
	loadEnvFileIntoProcess(path.join(cwd, ".env.migrate"));
	const password = process.env.CONNECTOR_ROLE_PASSWORD;
	if (!password) {
		throw new Error(
			"CONNECTOR_ROLE_PASSWORD is missing. Put a generated password in a git-ignored .env.migrate file (see .env.migrate.example) and never commit or paste it into chat.",
		);
	}
	if (password.length < 16 || !/^[A-Za-z0-9!@#$%^&*()_+\-=]{16,}$/.test(password)) {
		throw new Error(
			"CONNECTOR_ROLE_PASSWORD must be at least 16 characters using only letters, digits and !@#$%^&*()_+-=.",
		);
	}
	return password;
}

export async function setConnectorPassword({ databaseUrl, password } = {}) {
	const url = databaseUrl ?? resolveMigrationDatabaseUrl();
	const secret = password ?? resolveConnectorPassword();
	const client = new Client({ connectionString: normalizeDatabaseUrl(url) });
	client.on("error", (error) => {
		console.error(`[db:connector-password] database client error: ${error.message}`);
	});
	await client.connect();
	try {
		await client.query(
			`ALTER ROLE "${ROLE_NAME}" WITH LOGIN PASSWORD '${secret}'`,
		);
		const res = await client.query(
			`SELECT rolbypassrls, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole
			 FROM pg_roles WHERE rolname = $1`,
			[ROLE_NAME],
		);
		const role = res.rows[0];
		if (!role) throw new Error(`Role "${ROLE_NAME}" does not exist; run npm run db:migrate first.`);
		if (role.rolbypassrls === true) {
			throw new Error(`Role "${ROLE_NAME}" has BYPASSRLS, which skips row-level security.`);
		}
		return { target: describeDatabaseTarget(url), role };
	} finally {
		await client.end().catch(() => {});
	}
}

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	try {
		const result = await setConnectorPassword();
		console.log(`Connector role password updated on ${result.target}.`);
		console.log(
			`Role ${ROLE_NAME}: login=${result.role.rolcanlogin}, BYPASSRLS=${result.role.rolbypassrls}, superuser=${result.role.rolsuper}, createdb=${result.role.rolcreatedb}, createrole=${result.role.rolcreaterole}.`,
		);
	} catch (error) {
		console.error(
			`Connector role password update failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}
