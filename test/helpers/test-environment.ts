/** Explicit operational inputs for test children; agent/session and PM discovery state are fixture-owned. */
export const TEST_ENVIRONMENT_KEYS = [
  "PATH", "Path", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE",
  "NODE_V8_COVERAGE", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "CI", "GITHUB_ACTIONS",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CEILING_DIRECTORIES",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "npm_execpath", "npm_node_execpath", "npm_config_cache", "npm_config_userconfig", "NPM_CONFIG_USERCONFIG", "npm_config_registry", "NPM_CONFIG_REGISTRY",
  "BUN_INSTALL", "BUN_BE_BUN", "PM_VCS_CRASH_TMPDIR", "PM_TEST_DEPTH", "PM_TEST_TIME_SCALE",
] as const;

/**
 * Select only operational keys, then add deliberate fixture overrides; no host environment object is copied.
 * Every child hard-disables pm telemetry and Sentry: a fixture's `PM_TELEMETRY_SOURCE_CONTEXT` label
 * otherwise permits test delivery, and served-defects' expected refusals reached the production project.
 */
export function testEnvironment(overrides: NodeJS.ProcessEnv = {}, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const selected: NodeJS.ProcessEnv = {};
  for (const key of TEST_ENVIRONMENT_KEYS) if (source[key] !== undefined) selected[key] = source[key];
  return { ...selected, NODE_ENV: "test", PM_SEARCH_REFRESH_INLINE: "1", PM_AGENT_PROBES: "0", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", NODE_V8_COVERAGE: selected.NODE_V8_COVERAGE ?? "", ...overrides };
}
