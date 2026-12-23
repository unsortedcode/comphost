/**
 * Was a token issued at `iat` (seconds) ended since: by "sign out everywhere",
 * or by an admin resetting the user's password or second step?
 * @param   {Object} user  with sessions_since
 * @param   {number} iat   the token's
 * @returns {boolean}
 */
export const sessionEnded = (user, iat) => !!user?.sessions_since && (Number(iat) || 0) < user.sessions_since;
