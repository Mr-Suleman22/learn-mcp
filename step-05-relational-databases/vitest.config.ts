import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_SECRET, TEST_BASE_URL } from "./test/test-constants";

// Two isolated Vitest projects:
// - node-db: runs scripts/migrate.mjs directly in Node against an isolated Postgres database
//   per test file (created on, and dropped from, a per-run Neon test branch).
// - worker: runs MCP servers in workerd via @cloudflare/vitest-plugin, with DATABASE_URL bound
//   to the per-run Neon test branch (explicit bindings win over .dev.vars, so tests NEVER
//   touch the developer's dev branch or production-like branches).
// Both projects run test/db/global-setup.ts, which creates a throwaway Neon branch from
// NEON_PARENT_BRANCH_ID (clean main) and always deletes it in teardown.
export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "node-db",
					environment: "node",
					include: ["test/db/**/*.test.ts"],
					globalSetup: ["./test/db/global-setup.ts"],
					testTimeout: 120_000,
					hookTimeout: 180_000,
				},
			},
			{
				plugins: [
					cloudflareTest(({ inject }) => ({
						config: true,
						miniflare: {
							bindings: {
								DATABASE_URL: inject("testDatabaseUrl"),
								BETTER_AUTH_SECRET: TEST_SECRET,
								BETTER_AUTH_URL: TEST_BASE_URL,
							},
						},
					})),
				],
				test: {
					name: "worker",
					include: ["test/*.test.ts", "test/worker/**/*.test.ts"],
					exclude: ["test/db/**"],
					globalSetup: ["./test/db/global-setup.ts"],
					testTimeout: 120_000,
					hookTimeout: 180_000,
				},
			},
		],
	},
});
