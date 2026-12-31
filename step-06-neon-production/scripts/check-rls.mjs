import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUERIES_FILE = path.join(ROOT, "src", "sales", "queries.ts");
const TOOLS_FILE = path.join(ROOT, "src", "sales", "tools.ts");
const MIGRATIONS_DIR = path.join(ROOT, "db", "migrations");
const BUSINESS_TABLE_REF =
	/\b(?:public|staging)\.(?:customers|categories|products|orders|order_items|flat_sales|sales_1nf|orders_2nf|order_lines_2nf)\b/;

function sqlLiterals(source) {
	const literals = [];
	const regex = /`([^`]*)`|"([^"\n]*(?:\\.[^"\n]*)*)"/g;
	let match;
	while ((match = regex.exec(source)) !== null) {
		const text = match[1] ?? match[2] ?? "";
		if (BUSINESS_TABLE_REF.test(text)) {
			literals.push(text);
		}
	}
	return literals;
}

export function runRlsChecks() {
	const failures = [];

	const queries = fs.readFileSync(QUERIES_FILE, "utf8");
	const tools = fs.readFileSync(TOOLS_FILE, "utf8");

	if (/\bwithClient\s*\(/.test(queries)) {
		failures.push(
			"src/sales/queries.ts calls withClient directly; every business query must go through forTenant(ctx, fn).",
		);
	}
	if (
		/\b(?:runBusinessQuestion|listOrders|getSalesSummary|createOrder|describeBusinessSchema|compareFlatAndNormalized)\(\s*ctx\.databaseUrl\b/.test(
			tools,
		)
	) {
		failures.push(
			"src/sales/tools.ts passes ctx.databaseUrl to a query; pass ctx so forTenant sets app.tenant_id.",
		);
	}

	const literals = sqlLiterals(queries);
	if (literals.length === 0) {
		failures.push("No business-table SQL literals found in src/sales/queries.ts.");
	}
	for (const [index, sql] of literals.entries()) {
		const cleaned = sql.replace(/\s+/g, " ").trim();
		const isInsert = /^INSERT\s+INTO/i.test(cleaned);
		const scoped = isInsert
			? /\(\s*org_id\s*,/.test(cleaned)
			: /\bWHERE\b[\s\S]*\borg_id\s*=/.test(cleaned);
		if (!scoped) {
			failures.push(
				`Business SQL #${index + 1} has no org_id filter: ${cleaned.slice(0, 140)}...`,
			);
		}
	}

	const migrationFiles = fs
		.readdirSync(MIGRATIONS_DIR)
		.filter((name) => name.endsWith(".sql"))
		.sort();
	const rlsMigration = migrationFiles.find((name) => name.includes("_rls"));
	if (!rlsMigration) {
		failures.push("No RLS migration found in db/migrations.");
	} else {
		const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, rlsMigration), "utf8");
		if (!/ENABLE ROW LEVEL SECURITY/.test(sql) || !/FORCE ROW LEVEL SECURITY/.test(sql)) {
			failures.push(`${rlsMigration} must ENABLE and FORCE ROW LEVEL SECURITY.`);
		}
		if (/WITH\s+CHECK\s*\(\s*true\s*\)/i.test(sql) || /USING\s*\(\s*true\s*\)/i.test(sql)) {
			failures.push(`${rlsMigration} contains a permissive true policy.`);
		}
		if (
			!/USING \(org_id = current_setting\(''app\.tenant_id'', true\)\)/.test(sql) ||
			!/WITH CHECK \(org_id = current_setting\(''app\.tenant_id'', true\)\)/.test(sql)
		) {
			failures.push(`${rlsMigration} must pair USING and WITH CHECK on current_setting('app.tenant_id', true).`);
		}
	}

	for (const file of migrationFiles) {
		const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
		if (/CREATE\s+(?:OR\s+REPLACE\s+)?(?:SECURITY\s+DEFINER\s+)?FUNCTION/i.test(sql)) {
			if (/SECURITY\s+DEFINER/i.test(sql)) {
				failures.push(`${file} defines a SECURITY DEFINER function.`);
			}
		}
		if (/CREATE\s+(?:MATERIALIZED\s+)?VIEW/i.test(sql)) {
			failures.push(`${file} defines a view or materialized view; verify security_invoker=true.`);
		}
		if (/GRANT\s+TRUNCATE/i.test(sql)) {
			failures.push(`${file} grants TRUNCATE on a business table.`);
		}
	}

	return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const failures = runRlsChecks();
	if (failures.length > 0) {
		console.error("RLS query/policy check FAILED:");
		for (const failure of failures) console.error(`- ${failure}`);
		process.exitCode = 1;
	} else {
		console.log("RLS query/policy check passed: every business SQL has an org_id filter and runs inside forTenant.");
	}
}
