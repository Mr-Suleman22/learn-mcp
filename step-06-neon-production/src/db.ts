import { Client, type QueryResult, type QueryResultRow } from "pg";

export interface Queryable {
	query<R extends QueryResultRow = QueryResultRow>(
		text: string,
		values?: unknown[],
	): Promise<QueryResult<R>>;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

// Normalizes a Postgres URL for node-postgres on Workers:
// - strips channel_binding (pg only uses SCRAM channel binding when explicitly enabled and compatible)
// - uses sslmode=verify-full on remote hosts (same strict verification pg gives sslmode=require today,
//   without pg-connection-string's deprecation warning on every new Client)
// - uses sslmode=disable for local non-TLS Postgres on 127.0.0.1 / localhost
export function normalizeDatabaseUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		throw new Error("DATABASE_URL is empty.");
	}
	const url = new URL(trimmed);
	if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
		throw new Error("DATABASE_URL must be a postgres:// or postgresql:// connection string.");
	}
	url.searchParams.delete("channel_binding");
	const isLocal = LOCAL_HOSTS.has(url.hostname);
	const currentSslMode = url.searchParams.get("sslmode");
	if (isLocal && (!currentSslMode || currentSslMode === "disable")) {
		url.searchParams.set("sslmode", "disable");
	} else {
		url.searchParams.set("sslmode", "verify-full");
	}
	return url.toString();
}

export function describeDatabaseTarget(rawUrl: string): string {
	try {
		const url = new URL(rawUrl.trim());
		return `${url.hostname}${url.pathname}`;
	} catch {
		return "unknown target";
	}
}

// Opens one Client per unit of work and always closes it in finally.
// Never shares a Client or Pool across Worker requests: sockets belong to the isolate/request
// that opened them. The 'error' listener is attached before connect() so a dropped connection
// is logged instead of crashing the isolate as an unhandled error event.
export async function withClient<T>(
	databaseUrl: string,
	fn: (client: Client) => Promise<T>,
	contextLabel = "sales-db",
): Promise<T> {
	const normalized = normalizeDatabaseUrl(databaseUrl);
	const client = new Client({
		connectionString: normalized,
		connectionTimeoutMillis: 10_000,
		query_timeout: 15_000,
	});

	client.on("error", (error: Error) => {
		console.error(`[${contextLabel}] idle database client error: ${error.message}`);
	});

	let connected = false;
	try {
		await client.connect();
		connected = true;
		return await fn(client);
	} finally {
		if (connected) {
			try {
				await client.end();
			} catch (closeError) {
				console.error(
					`[${contextLabel}] failed to close database client cleanly: ${
						closeError instanceof Error ? closeError.message : String(closeError)
					}`,
				);
			}
		}
	}
}

export type TenantDbContext = {
	databaseUrl: string;
	orgId: string;
};

// The one place that opens a tenant transaction. app.tenant_id is set transaction-locally
// (third argument true) from the verified token's org_id, never from tool input, so RLS
// policies and org-scoped WHERE clauses agree on the same company for the whole unit of work.
export async function forTenant<T>(
	ctx: TenantDbContext,
	fn: (client: Client) => Promise<T>,
	contextLabel = "sales-db",
): Promise<T> {
	return withClient(ctx.databaseUrl, async (client) => {
		await client.query("BEGIN");
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
			const result = await fn(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	}, contextLabel);
}

// Short, non-leaking message for tool callers; server logs get only the error class and SQLSTATE
// code, never the raw Postgres message, which can contain row values from a constraint violation.
export function logAndSanitizeDbError(context: string, error: unknown): string {
	const detail = error instanceof Error ? error.message : String(error);
	const code =
		error && typeof error === "object" && "code" in error
			? String((error as { code?: unknown }).code)
			: "unknown";
	console.error(`[${context}] database error (SQLSTATE ${code})`);
	if (/password|connection|timeout|ECONN|ENOTFOUND|TLS|SSL|socket|terminated/i.test(detail)) {
		return (
			"Could not reach the sales database right now. Check that DATABASE_URL is set to a valid Neon connection string, " +
			"that the branch is running, and that migrations have been applied with `npm run db:migrate`, then try again."
		);
	}
	return "The sales database could not complete that query. Check that migrations have been applied on this branch and try again.";
}
