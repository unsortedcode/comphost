import { useQuery } from "@tanstack/react-query";
import { camelize } from "humps";
import { getManagedSettings } from "src/api/backend";
import { isAdmin } from "src/modules/Permissions";
import { useUser } from "./useUser";

/**
 * Settings a master server keeps in sync here (read-only on this server).
 * `managedBy(category, idOrKey)` is the master's name, or undefined.
 */
const useManaged = () => {
	const { data: me } = useUser("me");
	const q = useQuery({
		queryKey: ["peers", "managed"],
		queryFn: getManagedSettings,
		enabled: isAdmin(me?.roles),
		retry: false,
		staleTime: 60 * 1000,
	});
	// The API client camelizes keys ("access-lists" arrives as "accessLists").
	const map = q.data || {};
	const of = (category: string) => map[camelize(category)] || {};
	return {
		managedBy: (category: string, idOrKey: number | string | undefined | null): string | undefined =>
			idOrKey === undefined || idOrKey === null ? undefined : of(category)[camelize(String(idOrKey))],
		/** the master's name when anything in the category is managed */
		anyManaged: (category: string): string | undefined => Object.values(of(category))[0],
	};
};

export { useManaged };
