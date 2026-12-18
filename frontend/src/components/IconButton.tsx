import cn from "classnames";
import type { ReactNode } from "react";
import { OverlayTrigger, Tooltip } from "react-bootstrap";
import { intl } from "src/locale";

interface Props {
	/** Locale id of what it does: the tooltip, and the name screen readers read. */
	label: string;
	icon: ReactNode;
	onClick: () => void;
	disabled?: boolean;
	className?: string;
}

/**
 * An icon-only button that names itself on hover and focus, for toolbars that
 * would otherwise wrap onto a second row of labelled buttons.
 */
function IconButton({ label, icon, onClick, disabled, className }: Props) {
	const text = intl.formatMessage({ id: label });
	return (
		<OverlayTrigger placement="bottom" delay={{ show: 250, hide: 0 }} overlay={<Tooltip>{text}</Tooltip>}>
			{/* A disabled button fires no mouse events, so the wrapper carries the tooltip. */}
			<span className="d-inline-flex">
				<button
					type="button"
					className={cn("btn btn-icon", className)}
					aria-label={text}
					disabled={disabled}
					onClick={onClick}
				>
					{icon}
				</button>
			</span>
		</OverlayTrigger>
	);
}

export { IconButton };
