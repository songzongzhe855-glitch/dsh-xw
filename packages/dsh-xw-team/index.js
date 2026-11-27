/**
 * Host half of dsh-xw-team.
 *
 * Intentionally empty. Every capability this bundle adds is a Client-slot
 * registration; the Host row exists only so the Loader carries the package and
 * the Client half is composed. Keeping the Host side inert means a defect here
 * can never break a model request or a tool schema.
 */
export function apply() {}
