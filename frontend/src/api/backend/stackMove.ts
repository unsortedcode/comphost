import * as api from "./base";
import { streamPost } from "./streamPost";

export interface MoveTarget {
	id: number;
	name: string;
	url: string;
}

export async function getMoveTargets(stackId: number): Promise<MoveTarget[]> {
	return await api.get({ url: `/stacks/${stackId}/move/targets` });
}

/** Would the stack fit on the peer under `name`? Problems stop it; warnings don't. */
export async function checkStackMove(
	stackId: number,
	peerId: number,
	name: string,
): Promise<{ problems: string[]; warnings: string[] }> {
	return await api.post({ url: `/stacks/${stackId}/move/check`, data: { peerId, name } });
}

/** Move or copy to a paired instance, with progress. */
export async function moveStack(
	stackId: number,
	o: {
		peerId: number;
		mode: "move" | "copy";
		name: string;
		exposures: boolean;
		cloudflare: boolean;
		warmup: boolean;
	},
	onProgress: (line: string) => void,
): Promise<{ ok: boolean; remote_id: number; url: string }> {
	return await streamPost(
		`/api/stacks/${stackId}/move`,
		{
			peer_id: o.peerId,
			mode: o.mode,
			name: o.name,
			exposures: o.exposures,
			cloudflare: o.cloudflare,
			warmup: o.warmup,
		},
		onProgress,
	);
}

/** Undo a move: stop the copy on the peer, start the stack here again. */
export async function startStackHereAgain(stackId: number): Promise<{ ok: boolean; stoppedThere: boolean }> {
	return await api.post({ url: `/stacks/${stackId}/move/undo` });
}
