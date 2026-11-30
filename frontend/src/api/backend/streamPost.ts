// Writes need the CSRF token echoed back from its readable cookie; the
// session itself rides along in the HttpOnly cookie.
const csrfHeader = (): Record<string, string> => {
	const m = document.cookie.match(/(?:^|; )comphost_csrf=([^;]*)/);
	return m ? { "X-CSRF-Token": decodeURIComponent(m[1]) } : {};
};

/**
 * POST a JSON body to an endpoint that answers with server-sent events:
 * `data:` lines are progress, `event: done` carries the result, `event: error`
 * the failure (thrown). Resolves with the done payload.
 * @param url         API path, e.g. "/api/stacks/1/backup/run"
 * @param body        sent as JSON (snake_case, as the API expects)
 * @param onProgress  called with each progress line
 */
export async function streamPost<T = unknown>(
	url: string,
	body: Record<string, unknown>,
	onProgress: (line: string) => void,
): Promise<T> {
	const res = await fetch(url, {
		method: "POST",
		headers: { ...csrfHeader(), "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!res.ok || !res.body) {
		let message = `Failed to start (HTTP ${res.status})`;
		try {
			message = (await res.json())?.error?.message || message;
		} catch {
			// not JSON
		}
		throw new Error(message);
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let event = "";
	let failure: string | null = null;
	let result: T | undefined;
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (line.startsWith("event: ")) {
				event = line.slice(7).trim();
			} else if (line.startsWith("data: ")) {
				const payload = line.slice(6);
				if (event === "error") {
					try {
						failure = JSON.parse(payload).message;
					} catch {
						failure = payload;
					}
					event = "";
				} else if (event === "done") {
					try {
						result = JSON.parse(payload);
					} catch {
						result = undefined;
					}
					event = "";
				} else if (payload.trim()) {
					onProgress(payload);
				}
			}
		}
	}
	if (failure) {
		throw new Error(failure);
	}
	return result as T;
}
