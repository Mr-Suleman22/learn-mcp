import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { inject } from "vitest";
import worker from "../src/index";
import { TEST_SECRET, TEST_BASE_URL } from "./test-constants";

export { TEST_AUTH_SECRET, TEST_SECRET, TEST_BASE_URL } from "./test-constants";

const MIGRATION = `
create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
create table "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "activeOrganizationId" text);
create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);
create table "jwks" ("id" text not null primary key, "publicKey" text not null, "privateKey" text not null, "createdAt" date not null, "expiresAt" date, "alg" text, "crv" text);
create table "oauthClient" ("id" text not null primary key, "clientId" text not null unique, "clientSecret" text, "clientDiscoveryId" text, "disabled" integer, "skipConsent" integer, "enableEndSession" integer, "subjectType" text, "scopes" text, "clientCredentialsScopes" text, "userId" text references "user" ("id") on delete cascade, "createdAt" date, "updatedAt" date, "name" text, "uri" text, "icon" text, "contacts" text, "tos" text, "policy" text, "softwareId" text, "softwareVersion" text, "softwareStatement" text, "redirectUris" text not null, "postLogoutRedirectUris" text, "backchannelLogoutUri" text, "backchannelLogoutSessionRequired" integer, "tokenEndpointAuthMethod" text, "applicationType" text, "jwks" text, "jwksUri" text, "grantTypes" text, "responseTypes" text, "requirePKCE" integer, "dpopBoundAccessTokens" integer, "referenceId" text, "metadata" text);
create table "oauthResource" ("id" text not null primary key, "identifier" text not null unique, "name" text not null, "accessTokenTtl" integer, "refreshTokenTtl" integer, "signingAlgorithm" text, "signingKeyId" text, "allowedScopes" text, "customClaims" text, "dpopBoundAccessTokensRequired" integer, "disabled" integer, "createdAt" date, "updatedAt" date, "policyVersion" integer, "metadata" text);
create table "oauthClientResource" ("id" text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "resourceId" text not null references "oauthResource" ("identifier") on delete cascade, "metadata" text, "createdAt" date);
create table "oauthRefreshToken" ("id" text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text not null references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "expiresAt" date not null, "createdAt" date not null, "revoked" date, "rotatedAt" date, "rotationReplayResponse" text, "rotationReplayExpiresAt" date, "authTime" date, "confirmation" text, "scopes" text not null);
create table "oauthAccessToken" ("id" text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "refreshId" text references "oauthRefreshToken" ("id") on delete cascade, "expiresAt" date not null, "createdAt" date not null, "revoked" date, "confirmation" text, "scopes" text not null);
create table "oauthConsent" ("id" text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "resources" text, "requestedUserInfoClaims" text, "scopes" text not null, "createdAt" date not null, "updatedAt" date not null);
create table "oauthClientAssertion" ("id" text not null primary key, "expiresAt" date not null);
create table "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
create table "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);
create table "invitation" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "email" text not null, "role" text, "status" text not null, "expiresAt" date not null, "createdAt" date not null, "inviterId" text not null references "user" ("id") on delete cascade);
create index "session_userId_idx" on "session" ("userId");
create index "account_userId_idx" on "account" ("userId");
create index "verification_identifier_idx" on "verification" ("identifier");
create index "oauthClient_userId_idx" on "oauthClient" ("userId");
create index "oauthClientResource_clientId_idx" on "oauthClientResource" ("clientId");
create index "oauthClientResource_resourceId_idx" on "oauthClientResource" ("resourceId");
create index "oauthRefreshToken_clientId_idx" on "oauthRefreshToken" ("clientId");
create index "oauthRefreshToken_sessionId_idx" on "oauthRefreshToken" ("sessionId");
create index "oauthRefreshToken_userId_idx" on "oauthRefreshToken" ("userId");
create index "oauthRefreshToken_authorizationCodeId_idx" on "oauthRefreshToken" ("authorizationCodeId");
create index "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");
create index "oauthAccessToken_sessionId_idx" on "oauthAccessToken" ("sessionId");
create index "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");
create index "oauthAccessToken_authorizationCodeId_idx" on "oauthAccessToken" ("authorizationCodeId");
create index "oauthAccessToken_refreshId_idx" on "oauthAccessToken" ("refreshId");
create index "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");
create index "oauthConsent_userId_idx" on "oauthConsent" ("userId");
create index "member_organizationId_idx" on "member" ("organizationId");
create index "member_userId_idx" on "member" ("userId");
create index "invitation_organizationId_idx" on "invitation" ("organizationId");
create index "invitation_email_idx" on "invitation" ("email");
create unique index "oauthClientResource_clientId_resourceId_uidx" on "oauthClientResource" ("clientId", "resourceId");
`;

let migrated = false;

export function testEnv() {
	const databaseUrl =
		inject("testDatabaseUrl") ||
		(env as unknown as { DATABASE_URL?: string }).DATABASE_URL ||
		"";
	return {
		...env,
		DATABASE_URL: databaseUrl,
		BETTER_AUTH_SECRET: TEST_SECRET,
		BETTER_AUTH_URL: TEST_BASE_URL,
	};
}

export async function fetchWorker(pathOrUrl: string, init?: RequestInit): Promise<Response> {
	const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${TEST_BASE_URL}${pathOrUrl}`;
	const headers = new Headers(init?.headers);
	if (!headers.has("host")) headers.set("host", "localhost");
	const req = new Request(url, { ...init, headers });
	const ctx = createExecutionContext();
	const res = await worker.fetch(req, testEnv(), ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

export async function ensureMigrations() {
	if (migrated) return;
	const statements = MIGRATION.split(";")
		.map((s) => s.trim())
		.filter(Boolean)
		.map((s) => env.DB.prepare(s));
	await env.DB.batch(statements);
	migrated = true;
}

export async function resetDb() {
	await ensureMigrations();
	const tables = [
		"oauthAccessToken",
		"oauthRefreshToken",
		"oauthClientResource",
		"oauthConsent",
		"oauthClientAssertion",
		"oauthClient",
		"invitation",
		"member",
		"organization",
		"account",
		"session",
		"verification",
		"user",
	];
	await env.DB.batch(tables.map((t) => env.DB.prepare(`delete from "${t}"`)));
}

function b64url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function makePkce() {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

export async function signUpAndGetToken(opts: {
	email: string;
	password: string;
	name: string;
	joinOrgId?: string;
	joinRole?: string;
}) {
	await ensureMigrations();
	const { email, password, name, joinOrgId, joinRole = "member" } = opts;
	const redirectUri = `${TEST_BASE_URL}/callback`;
	const resource = `${TEST_BASE_URL}/mcp`;

	const reg = await fetchWorker("/api/auth/oauth2/register", {
		method: "POST",
		headers: { "content-type": "application/json", origin: TEST_BASE_URL },
		body: JSON.stringify({
			client_name: "test-client",
			application_type: "native",
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			scope: "openid profile email offline_access",
		}),
	});
	if (reg.status !== 201 && reg.status !== 200) {
		throw new Error(`register failed: ${reg.status} ${await reg.text()}`);
	}
	const client = (await reg.json()) as { client_id: string };

	const signUp = await fetchWorker("/api/auth/sign-up/email", {
		method: "POST",
		headers: { "content-type": "application/json", origin: TEST_BASE_URL },
		body: JSON.stringify({ name, email, password }),
	});
	const signUpBody = await signUp.text();
	if (signUp.status !== 200) {
		throw new Error(`sign-up failed: ${signUp.status} ${signUpBody}`);
	}
	const setCookies = signUp.headers.getSetCookie ? signUp.headers.getSetCookie() : [signUp.headers.get("set-cookie") ?? ""];
	const cookie = setCookies
		.map((c) => c.split(";")[0])
		.filter(Boolean)
		.join("; ");
	if (!cookie) throw new Error(`no session cookie: ${signUpBody}`);

	const signUpJson = JSON.parse(signUpBody) as { user?: { id?: string } };
	const userId = signUpJson.user?.id;
	if (!userId) throw new Error(`no user.id in sign-up response: ${signUpBody}`);

	if (joinOrgId) {
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`,
			).bind(`m_${crypto.randomUUID()}`, joinOrgId, userId, joinRole, new Date().toISOString()),
			env.DB.prepare(`UPDATE session SET activeOrganizationId = ? WHERE userId = ?`).bind(
				joinOrgId,
				userId,
			),
		]);
	}

	const { verifier, challenge } = await makePkce();
	const authUrl = new URL(`${TEST_BASE_URL}/api/auth/oauth2/authorize`);
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", client.client_id);
	authUrl.searchParams.set("redirect_uri", redirectUri);
	authUrl.searchParams.set("scope", "openid profile email offline_access");
	authUrl.searchParams.set("code_challenge", challenge);
	authUrl.searchParams.set("code_challenge_method", "S256");
	authUrl.searchParams.set("state", "test-state");
	authUrl.searchParams.set("resource", resource);
	const consentRes = await fetchWorker(authUrl.toString(), {
		headers: { cookie },
		redirect: "manual",
	});

	let code: string | null = null;
	const location = consentRes.headers.get("location");
	if (location) {
		const loc = new URL(location, TEST_BASE_URL);
		if (loc.searchParams.get("code")) {
			code = loc.searchParams.get("code");
		} else {
			const oauthQuery = loc.search.slice(1);
			const consent = await fetchWorker("/api/auth/oauth2/consent", {
				method: "POST",
				headers: { "content-type": "application/json", cookie, origin: TEST_BASE_URL },
				body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
			});
			const consentText = await consent.text();
			let consentBody: { url?: string } = {};
			try { consentBody = JSON.parse(consentText); } catch { /* not json */ }
			if (!consentBody.url) {
				throw new Error(`no consent redirect: status=${consent.status} body=${consentText} authorizeLoc=${location} authorizeStatus=${consentRes.status}`);
			}
			const redirectUrl = new URL(consentBody.url, TEST_BASE_URL);
			code = redirectUrl.searchParams.get("code");
		}
	} else {
		const text = await consentRes.text();
		const body = JSON.parse(text || "{}") as { url?: string };
		if (body.url) code = new URL(body.url).searchParams.get("code");
		else throw new Error(`authorize returned ${consentRes.status} without location or url: ${text}`);
	}
	if (!code) throw new Error(`no authorization code; status=${consentRes.status}`);

	const tokenRes = await fetchWorker("/api/auth/oauth2/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", origin: TEST_BASE_URL },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: client.client_id,
			code_verifier: verifier,
			resource,
		}).toString(),
	});
	const tokenBody = await tokenRes.text();
	if (tokenRes.status !== 200) throw new Error(`token failed: ${tokenRes.status} ${tokenBody}`);
	const tokens = JSON.parse(tokenBody) as { access_token: string };

	const sessionRow = await env.DB.prepare(
		`SELECT activeOrganizationId FROM session WHERE userId = ? ORDER BY createdAt DESC LIMIT 1`,
	)
		.bind(userId)
		.first<{ activeOrganizationId: string | null }>();
	const orgId = joinOrgId ?? sessionRow?.activeOrganizationId;
	if (!orgId) throw new Error("no org membership");
	return { accessToken: tokens.access_token, userId, orgId, cookie };
}

export function decodeJwtClaims(jwt: string): Record<string, unknown> {
	const part = jwt.split(".")[1] ?? "";
	const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
	return JSON.parse(atob(normalized)) as Record<string, unknown>;
}

