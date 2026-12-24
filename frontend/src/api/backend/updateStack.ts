import * as api from "./base";
import type { Stack } from "./models";

/** With `composeVersion`, refused when the file on the server isn't that version any more. */
export async function updateStack(item: Partial<Stack>): Promise<Stack> {
	return await api.put({
		url: `/stacks/${item.id}`,
		data: {
			composeContent: item.composeContent,
			composeFileName: item.composeFileName,
			previous: item.composeVersion,
		},
	});
}
