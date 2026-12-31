import fs from "node:fs";
import path from "node:path";

export function parseEnvText(text) {
	const out = {};
	for (const rawLine of String(text).split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		out[key] = value;
	}
	return out;
}

export function loadEnvFileIntoProcess(filePath, { override = false } = {}) {
	const resolved = path.resolve(filePath);
	if (!fs.existsSync(resolved)) return false;
	const values = parseEnvText(fs.readFileSync(resolved, "utf8"));
	for (const [key, value] of Object.entries(values)) {
		if (override || process.env[key] === undefined || process.env[key] === "") {
			process.env[key] = value;
		}
	}
	return true;
}

export function resolveMigrationDatabaseUrl(cwd = process.cwd()) {
	if (process.env.MIGRATION_DATABASE_URL) return process.env.MIGRATION_DATABASE_URL;
	loadEnvFileIntoProcess(path.join(cwd, ".env.migrate"));
	if (process.env.MIGRATION_DATABASE_URL) return process.env.MIGRATION_DATABASE_URL;
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	loadEnvFileIntoProcess(path.join(cwd, ".dev.vars"));
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	throw new Error(
		"No migration database URL found. Put MIGRATION_DATABASE_URL in a git-ignored .env.migrate file " +
			"(or DATABASE_URL in .dev.vars), or set MIGRATION_DATABASE_URL in your environment. " +
			"Never commit connection strings.",
	);
}

export function resolveTestConfig(cwd = process.cwd()) {
	loadEnvFileIntoProcess(path.join(cwd, ".env.test"));
	loadEnvFileIntoProcess(path.join(cwd, ".env.local"));
	const apiKey = process.env.NEON_API_KEY;
	const projectId = process.env.NEON_PROJECT_ID;
	const parentBranchId = process.env.NEON_PARENT_BRANCH_ID;
	if (!apiKey || !projectId || !parentBranchId) {
		const missing = [
			!apiKey ? "NEON_API_KEY" : null,
			!projectId ? "NEON_PROJECT_ID" : null,
			!parentBranchId ? "NEON_PARENT_BRANCH_ID" : null,
		]
			.filter(Boolean)
			.join(", ");
		throw new Error(
			`Missing test database configuration: ${missing}. ` +
				"Add these to a git-ignored .env.test file (see .env.test.example). " +
				"NEON_PARENT_BRANCH_ID must be a clean branch with no business tables (for example main), never step-05, step-06 or dev. " +
				"Never paste the API key into chat or commit it.",
		);
	}
	return { apiKey, projectId, parentBranchId };
}
