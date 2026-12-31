import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fetchClientMetadataResource,
	MetadataRedirectError,
} from "../src/cimd-transport.ts";

const CLIENT_ID_URL = "https://chatgpt.com/oauth/client.json";

function stubFetch(status: number, extraHeaders: Record<string, string> = {}): ReturnType<typeof vi.fn> {
	const fn = vi.fn(async () =>
		new Response(null, { status, headers: extraHeaders }),
	);
	vi.stubGlobal("fetch", fn);
	return fn;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("CIMD metadata fetcher", () => {
	it.each([301, 302, 303, 307, 308])(
		"refuses HTTP %i redirects without following Location",
		async (status) => {
			const fetchMock = stubFetch(status, { location: "https://evil.example/client.json" });

			await expect(
				fetchClientMetadataResource(CLIENT_ID_URL, {
					headers: new Headers({ Accept: "application/json" }),
					redirect: "follow",
				}),
			).rejects.toThrow(MetadataRedirectError);

			try {
				await fetchClientMetadataResource(CLIENT_ID_URL, {
					headers: new Headers(),
				});
			} catch (error) {
				expect((error as MetadataRedirectError).status).toBe(status);
				expect((error as MetadataRedirectError).location).toBe("https://evil.example/client.json");
			}
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
		},
	);

	it("allows 304 Not Modified and forwards If-None-Match for cache revalidation", async () => {
		const fetchMock = stubFetch(304, {
			etag: '"v1"',
			"cache-control": "public, max-age=300",
		});

		const response = await fetchClientMetadataResource(CLIENT_ID_URL, {
			headers: new Headers({ Accept: "application/json", "If-None-Match": '"v1"' }),
			redirect: "manual",
		});

		expect(response.status).toBe(304);
		expect(response.redirected).toBe(false);
		expect(response.headers.get("etag")).toBe('"v1"');
		expect(response.headers.get("cache-control")).toBe("public, max-age=300");
		const passedHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
		expect(passedHeaders.get("If-None-Match")).toBe('"v1"');
		expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
	});

	it("refuses non-https and private or loopback hosts", async () => {
		const fetchMock = stubFetch(200);
		for (const url of [
			"http://chatgpt.com/oauth/client.json",
			"https://127.0.0.1/client.json",
			"https://localhost/client.json",
			"https://169.254.169.254/latest/meta-data/",
			"https://[::1]/client.json",
			"https://10.0.0.5/client.json",
		]) {
			await expect(
				fetchClientMetadataResource(url, { headers: new Headers() }),
			).rejects.toThrow();
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
