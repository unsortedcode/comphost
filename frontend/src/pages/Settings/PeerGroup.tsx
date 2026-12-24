import { IconAffiliate } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import {
	connectPeerGroup,
	getPeerGroup,
	type Peer,
	type PeerScope,
	setPeerGroupMember,
	setPeerGroupScopes,
} from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";
import { PERSONAL_SCOPES, ScopePicker } from "./PeerScopes";

type Results = Awaited<ReturnType<typeof connectPeerGroup>>["results"];

/**
 * This server as a group master: which paired servers are members, what members
 * may do on each other, and pairing them all with each other — so they keep
 * seeing and running each other when this server is gone.
 */
export default function PeerGroup({
	self,
	peers,
	run,
	busy,
}: {
	/** this server's name */
	self: string;
	peers: Peer[];
	run: (key: string, fn: () => Promise<ReactNode | undefined>) => Promise<void>;
	busy: string;
}) {
	const queryClient = useQueryClient();
	const group = useQuery({ queryKey: ["peers", "group"], queryFn: getPeerGroup });
	const [scopes, setScopes] = useState<PeerScope[]>([]);
	const [results, setResults] = useState<Results | null>(null);

	useEffect(() => {
		if (group.data) setScopes(group.data.memberScopes);
	}, [group.data]);

	const refresh = () => queryClient.invalidateQueries({ queryKey: ["peers"] });
	const members = peers.filter((p) => p.groupMember);

	return (
		<div className="mb-4">
			<h4>
				<IconAffiliate size={16} className="me-1" />
				<T id="peers.group" />
			</h4>
			<p className="text-secondary small">
				<T id="peers.group.help" data={{ self }} />
			</p>
			<div className="mb-3">
				{peers.map((p) => {
					const consents = !!p.granted?.includes("group");
					return (
						<label key={p.id} className="form-check mb-1">
							<input
								type="checkbox"
								className="form-check-input"
								checked={p.groupMember}
								disabled={!!busy || (!consents && !p.groupMember)}
								onChange={(e) =>
									run(`member-${p.id}`, async () => {
										await setPeerGroupMember(p.id, e.target.checked);
										refresh();
										return undefined;
									})
								}
							/>
							<span className="form-check-label small">
								{p.name}
								{!consents && (
									<span className="text-secondary ms-1">
										<T id="peers.group.no-consent" data={{ self }} />
									</span>
								)}
							</span>
						</label>
					);
				})}
			</div>
			<ScopePicker
				heading={<T id="peers.group.member-scopes" />}
				value={scopes}
				onChange={setScopes}
				disabled={!!busy}
				without={PERSONAL_SCOPES}
			/>
			<div className="d-flex gap-2 mt-2">
				<Button
					size="sm"
					disabled={!!busy}
					isLoading={busy === "group-scopes"}
					onClick={() =>
						run("group-scopes", async () => {
							await setPeerGroupScopes(scopes);
							refresh();
							return <T id="peers.group.scopes-saved" />;
						})
					}
				>
					<T id="peers.group.save-scopes" />
				</Button>
				<Button
					size="sm"
					actionType="primary"
					disabled={!!busy || members.length < 2}
					isLoading={busy === "group-connect"}
					onClick={() =>
						run("group-connect", async () => {
							await setPeerGroupScopes(scopes);
							const r = await connectPeerGroup();
							setResults(r.results);
							refresh();
							return undefined;
						})
					}
				>
					<T id="peers.group.connect" />
				</Button>
			</div>
			{results && (
				<ul className="small mt-2 mb-0">
					{results.map((r) => (
						<li key={`${r.a}-${r.b}`} className={r.result === "failed" ? "text-red" : undefined}>
							{r.a}
							{r.b ? ` ↔ ${r.b}` : ""}: <T id={`peers.group.result.${r.result}`} />
							{r.error ? ` (${r.error})` : ""}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
