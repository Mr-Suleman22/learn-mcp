import { cimd } from "@better-auth/cimd";
import type { CimdOptions } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins";
import { getOrgAdapter, organization } from "better-auth/plugins/organization";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { fetchClientMetadataResource } from "./cimd-transport";

export const ORG_ID_CLAIM = "orgId";

export interface AuthEnv {
	DB: D1Database;
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_URL: string;
}

const organizationOptions = {
	creatorRole: "admin",
	roles: { admin: adminAc, member: memberAc },
	allowUserToCreateOrganization: true,
} satisfies Parameters<typeof organization>[0];

const fetchCimdMetadata: NonNullable<CimdOptions["fetchClientMetadataResource"]> = (
	input,
	init,
) => {
	const url =
		typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	return fetchClientMetadataResource(url, {
		headers: init?.headers ?? {},
		redirect: "manual",
		...(init?.signal ? { signal: init.signal } : {}),
	});
};

export function mcpResourceUrl(baseURL: string): string {
	return new URL("/mcp", baseURL).toString();
}

export function createAuth(options: {
	database: BetterAuthOptions["database"];
	secret: string;
	baseURL: string;
}) {
	const { database, secret, baseURL } = options;
	const resource = mcpResourceUrl(baseURL);

	return betterAuth({
		database,
		secret,
		baseURL,
		emailAndPassword: {
			enabled: true,
		},
		databaseHooks: {
			session: {
				create: {
					before: async (session, context) => {
						if (!context) return;
						const adapter = getOrgAdapter(context.context, organizationOptions);
						const organizations = await adapter.listOrganizations(session.userId);
						let orgId: string;
						if (organizations.length === 0) {
							const label = session.userId.slice(0, 8);
							const suffix = crypto.randomUUID().slice(0, 8);
							const created = await adapter.createOrganization({
								organization: {
									name: `Personal company ${label}`,
									slug: `personal-${label}-${suffix}`,
									createdAt: new Date(),
								},
							});
							await adapter.createMember({
								userId: session.userId,
								organizationId: created.id,
								role: organizationOptions.creatorRole,
							});
							orgId = created.id;
						} else {
							const requested = session.activeOrganizationId;
							const match =
								typeof requested === "string"
									? organizations.find((org) => org.id === requested)
									: undefined;
							orgId = match ? match.id : organizations[0].id;
						}
						return {
							data: {
								...session,
								activeOrganizationId: orgId,
							},
						};
					},
				},
			},
		},
		plugins: [
			jwt(),
			mcp({
				resource,
				scopes: ["openid", "profile", "email", "offline_access"],
				loginPage: "/login",
				consentPage: "/consent",
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				extensions: [
					{
						claims: {
							accessToken: async ({ sessionId }) => {
								if (!sessionId) return {};
								const orgId = await resolveSessionOrgId(database, sessionId);
								return orgId ? { [ORG_ID_CLAIM]: orgId } : {};
							},
						},
					},
				],
			}),
			cimd({
				fetchClientMetadataResource: fetchCimdMetadata,
				metadataProfile: "mcp-2026-07-28",
			}),
			organization(organizationOptions),
		],
	});
}

export type AuthInstance = ReturnType<typeof createAuth>;

async function resolveSessionOrgId(
	database: BetterAuthOptions["database"],
	sessionId: string,
): Promise<string | null> {
	const d1 = database as D1Database;
	if (typeof d1.prepare !== "function") return null;
	const row = await d1
		.prepare(
			`SELECT COALESCE(
				s.activeOrganizationId,
				(SELECT m.organizationId FROM member m WHERE m.userId = s.userId ORDER BY m.createdAt ASC LIMIT 1)
			) AS orgId
			FROM session s WHERE s.id = ?`,
		)
		.bind(sessionId)
		.first<{ orgId: string | null }>();
	return row?.orgId ?? null;
}
