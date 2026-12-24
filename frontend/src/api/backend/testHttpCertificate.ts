import { camelize } from "humps";
import * as api from "./base";

export async function testHttpCertificate(domains: string[]): Promise<Record<string, string>> {
	const result: Record<string, string> = await api.post({
		url: "/nginx/certificates/test-http",
		data: {
			domains,
		},
	});
	// The client camelizes the answer's keys, which here are the domains.
	return Object.fromEntries(domains.map((domain) => [domain, result[domain] ?? result[camelize(domain)]]));
}
