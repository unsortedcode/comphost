import { IconRefresh } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import Alert from "react-bootstrap/Alert";
import { getFleet } from "src/api/backend";
import { HasPermission, LoadingPage } from "src/components";
import { T } from "src/locale";
import { ADMIN, VIEW } from "src/modules/Permissions";
import AllStacks from "./AllStacks";
import InstanceCard from "./InstanceCard";

const VIEWS = ["servers", "stacks"] as const;
type View = (typeof VIEWS)[number];
const REMEMBER = "fleet-view";

/**
 * Every paired CompHost on one page: health, stacks, what needs attention, and
 * the common stack actions — run on whichever instance the stack lives on.
 * By server, or as one list of all stacks.
 */
export default function Fleet() {
	const queryClient = useQueryClient();
	const fleet = useQuery({ queryKey: ["fleet"], queryFn: getFleet, refetchInterval: 30 * 1000 });
	const [view, setView] = useState<View>(() => (localStorage.getItem(REMEMBER) === "stacks" ? "stacks" : "servers"));
	const show = (v: View) => {
		localStorage.setItem(REMEMBER, v);
		setView(v);
	};

	return (
		<HasPermission section={ADMIN} permission={VIEW} pageLoading loadingNoLogo>
			<div className="mt-4">
				<div className="d-flex align-items-center gap-2 mb-3">
					<h2 className="mb-0 me-auto">
						<T id="fleet" />
					</h2>
					<div className="btn-group">
						{VIEWS.map((v) => (
							<button
								key={v}
								type="button"
								className={`btn btn-sm ${view === v ? "btn-primary" : ""}`}
								aria-pressed={view === v}
								onClick={() => show(v)}
							>
								<T id={`fleet.by.${v}`} />
							</button>
						))}
					</div>
					<button
						type="button"
						className="btn btn-sm"
						disabled={fleet.isFetching}
						onClick={() => queryClient.invalidateQueries({ queryKey: ["fleet"] })}
					>
						<IconRefresh size={16} className="me-1" />
						<T id="fleet.refresh" />
					</button>
				</div>
				{fleet.isLoading ? (
					<LoadingPage noLogo />
				) : fleet.isError ? (
					<Alert variant="danger">{(fleet.error as Error).message}</Alert>
				) : view === "stacks" ? (
					<AllStacks instances={fleet.data || []} />
				) : (
					(fleet.data || []).map((i) => <InstanceCard key={`${i.peerId}`} instance={i} />)
				)}
			</div>
		</HasPermission>
	);
}
