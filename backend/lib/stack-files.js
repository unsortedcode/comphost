// The calls that read and change a stack's compose file and .env on another
// server. The same list serves three places, so they can't drift apart: the
// admin side (/api/fleet/:peer/stacks/:id/…), the paired server's side
// (/api/peer/fleet/stacks/:id/…) and the call from one to the other.

/** An edit of a .env: the whole file, or named values set in it. */
export const envEdit = {
	content: { type: "string" },
	variables: {
		type: "array",
		items: {
			type: "object",
			additionalProperties: false,
			required: ["name"],
			properties: { name: { type: "string" }, value: { type: "string" } },
		},
	},
};

/** The version of the file the edit started from (see internalStack.update and setEnv). */
const previous = { type: "string", maxLength: 100 };

const body = (properties, required = []) => ({ additionalProperties: false, required, properties });

/** op: what internal/fleet.js calls it; path: below the stack's address; body: null for none. */
export const FILE_ROUTES = [
	{ op: "compose", method: "get", path: "compose", body: null },
	{
		op: "save-compose",
		method: "put",
		path: "compose",
		// Both files in one go: checked together, saved both or neither.
		body: body(
			{
				content: { type: "string", minLength: 1 },
				previous,
				env_content: envEdit.content,
				env_previous: previous,
			},
			["content", "previous"],
		),
	},
	{ op: "env", method: "get", path: "env", body: null },
	{ op: "preview-env", method: "post", path: "env/preview", body: body(envEdit) },
	{ op: "save-env", method: "put", path: "env", body: body({ ...envEdit, previous }) },
	{
		op: "ssh-key",
		method: "post",
		path: "env/ssh-keygen",
		body: body({ type: { type: "string", enum: ["ed25519", "rsa"] } }),
	},
];
