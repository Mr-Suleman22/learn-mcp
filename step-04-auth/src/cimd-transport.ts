const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface MetadataFetchInit {
	headers: HeadersInit;
	redirect?: "manual" | "follow" | "error";
	signal?: AbortSignal;
}

export class MetadataRedirectError extends Error {
	readonly status: number;
	readonly location: string | null;

	constructor(status: number, location: string | null) {
		super(`Client ID Metadata Document redirect (HTTP ${status}) is not allowed`);
		this.name = "MetadataRedirectError";
		this.status = status;
		this.location = location;
	}
}

function isBlockedHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
		return true;
	}
	if (host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) {
		return true;
	}
	const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (ipv4) {
		const [a, b] = ipv4.slice(1).map(Number);
		if (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			a === 169 && b === 254 ||
			a === 172 && b >= 16 && b <= 31 ||
			a === 192 && b === 168 ||
			a >= 224
		) {
			return true;
		}
	}
	return false;
}

export async function fetchClientMetadataResource(
	clientIdUrl: string,
	init: MetadataFetchInit,
): Promise<Response> {
	const url = new URL(clientIdUrl);
	if (url.protocol !== "https:") {
		throw new Error("Client ID Metadata Document URL must use https");
	}
	if (isBlockedHost(url.hostname)) {
		throw new Error("Client ID Metadata Document URL host is not permitted");
	}

	const response = await fetch(url.toString(), {
		method: "GET",
		headers: init.headers,
		redirect: "manual",
		signal: init.signal,
	});

	if (REDIRECT_STATUSES.has(response.status)) {
		const location = response.headers.get("location");
		await response.body?.cancel();
		throw new MetadataRedirectError(response.status, location);
	}

	return response;
}
