import {
	IconBook,
	IconBrandDocker,
	IconHome,
	IconLock,
	IconServer2,
	IconSettings,
	IconShield,
	IconUser,
	IconWorld,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import cn from "classnames";
import React from "react";
import { getPeers } from "src/api/backend";
import { HasPermission, NavLink } from "src/components";
import { useUser } from "src/hooks";
import { T } from "src/locale";
import {
	ACCESS_LISTS,
	ADMIN,
	CERTIFICATES,
	isAdmin,
	type MANAGE,
	type Section,
	STACKS,
	VIEW,
} from "src/modules/Permissions";

interface MenuItem {
	label: string;
	icon?: React.ElementType;
	to?: string;
	items?: MenuItem[];
	permissionSection?: Section | typeof ADMIN;
	permission?: typeof VIEW | typeof MANAGE;
	/** only when this instance is paired with another */
	needsPeers?: boolean;
}

const menuItems: MenuItem[] = [
	{
		to: "/",
		icon: IconHome,
		label: "dashboard",
	},
	{
		// Every host kind in one list; each is filtered by its own permission server-side
		to: "/domains",
		icon: IconWorld,
		label: "domains",
	},
	{
		to: "/stacks",
		icon: IconBrandDocker,
		label: "stacks",
		permissionSection: STACKS,
		permission: VIEW,
	},
	{
		to: "/fleet",
		icon: IconServer2,
		label: "fleet",
		permissionSection: ADMIN,
		needsPeers: true,
	},
	{
		to: "/access",
		icon: IconLock,
		label: "access-lists",
		permissionSection: ACCESS_LISTS,
		permission: VIEW,
	},
	{
		to: "/certificates",
		icon: IconShield,
		label: "certificates",
		permissionSection: CERTIFICATES,
		permission: VIEW,
	},
	{
		to: "/users",
		icon: IconUser,
		label: "users",
		permissionSection: ADMIN,
	},
	{
		to: "/audit-log",
		icon: IconBook,
		label: "auditlogs",
		permissionSection: ADMIN,
	},
	{
		to: "/settings",
		icon: IconSettings,
		label: "settings",
		permissionSection: ADMIN,
	},
];

const getMenuItem = (item: MenuItem, onClick?: () => void) => {
	if (item.items && item.items.length > 0) {
		return getMenuDropown(item, onClick);
	}

	return (
		<HasPermission
			key={`item-${item.label}`}
			section={item.permissionSection}
			permission={item.permission || VIEW}
			hideError
		>
			<li className="nav-item">
				<NavLink to={item.to} onClick={onClick}>
					<span className="nav-link-icon d-md-none d-lg-inline-block">
						{item.icon && React.createElement(item.icon, { height: 24, width: 24 })}
					</span>
					<span className="nav-link-title">
						<T id={item.label} />
					</span>
				</NavLink>
			</li>
		</HasPermission>
	);
};

const getMenuDropown = (item: MenuItem, onClick?: () => void) => {
	const cns = cn("nav-item", "dropdown");
	return (
		<HasPermission
			key={`item-${item.label}`}
			section={item.permissionSection}
			permission={item.permission || VIEW}
			hideError
		>
			<li className={cns}>
				<a
					className="nav-link dropdown-toggle"
					href={item.to}
					data-bs-toggle="dropdown"
					data-bs-auto-close="outside"
					aria-expanded="false"
					role="button"
				>
					<span className="nav-link-icon d-md-none d-lg-inline-block">
						{item.icon ? React.createElement(item.icon, { height: 24, width: 24 }) : null}
					</span>
					<span className="nav-link-title">
						<T id={item.label} />
					</span>
				</a>
				<div className="dropdown-menu">
					{item.items?.map((subitem, idx) => {
						return (
							<HasPermission
								key={`${idx}-${subitem.to}`}
								section={subitem.permissionSection}
								permission={subitem.permission || VIEW}
								hideError
							>
								<NavLink to={subitem.to} isDropdownItem onClick={onClick}>
									<T id={subitem.label} />
								</NavLink>
							</HasPermission>
						);
					})}
				</div>
			</li>
		</HasPermission>
	);
};

export function SiteMenu() {
	const { data: me } = useUser("me");
	// Only admins can list pairings; don't ask for anyone else.
	const peers = useQuery({
		queryKey: ["peers"],
		queryFn: getPeers,
		enabled: isAdmin(me?.roles),
		retry: false,
		staleTime: 5 * 60 * 1000,
	});
	const hasPeers = !!peers.data?.peers.length;

	const closeMenu = () =>
		setTimeout(() => {
			const navbarToggler = document.querySelector<HTMLElement>(".navbar-toggler");
			const navbarMenu = document.querySelector("#navbar-menu");
			if (navbarToggler && navbarMenu?.classList.contains("show")) {
				navbarToggler.click();
			}
		}, 300);

	return (
		<header className="navbar-expand-md">
			<div className="collapse navbar-collapse" id="navbar-menu">
				<div className="navbar">
					<div className="container-xl">
						<div className="row flex-column flex-md-row flex-fill align-items-center">
							<div className="col">
								<ul className="navbar-nav">
									{menuItems
										.filter((item) => !item.needsPeers || hasPeers)
										.map((item) => getMenuItem(item, closeMenu))}
								</ul>
							</div>
						</div>
					</div>
				</div>
			</div>
		</header>
	);
}
