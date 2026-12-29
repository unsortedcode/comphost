import * as api from "./base";
import type { Stack } from "./models";

/** What an editor of the compose file and .env sends; the .env only when it was changed. */
export type StackEdit = Partial<Stack> & { envContent?: string; envVersion?: string };

/** With the versions it started from, refused when a file on the server isn't that any more. */
export async function updateStack(item: StackEdit): Promise<Stack> {
	return await api.put({
		url: `/stacks/${item.id}`,
		data: {
			composeContent: item.composeContent,
			composeFileName: item.composeFileName,
			previous: item.composeVersion,
			envContent: item.envContent,
			envPrevious: item.envContent === undefined ? undefined : item.envVersion,
		},
	});
}
