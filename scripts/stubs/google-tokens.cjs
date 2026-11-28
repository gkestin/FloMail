/** Stand-in for src/lib/server/google-tokens.ts in scripts/test-brain.mjs: no OAuth round-trip. */
class ReauthRequiredError extends Error {}

module.exports = {
  ReauthRequiredError,
  getAccessTokenForUser: async () => 'test-access-token',
  refreshAccessToken: async () => ({ accessToken: 'test-access-token', expiresIn: 3600 }),
  invalidateTokenCache: () => undefined,
};
