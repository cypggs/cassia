/** Only the desktop and session settings belong in user-controlled children.
 * An inherited process environment may contain credentials even in local dev. */
export function childEnvironment(extra: Record<string, string> = {}, env = process.env) {
  const out: Record<string, string> = {}
  for (const name of [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
    'TERM', 'COLORTERM', 'TMPDIR', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'WORKSPACE',
    'PI_CODING_AGENT_DIR', 'PI_SHELL_BACKSTOP_S', 'PI_SKIP_VERSION_CHECK',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'PLAYWRIGHT_BROWSERS_PATH', 'NODE_PATH',
    'SCREEN_GEOMETRY', 'CASSIA_SHARED_HOME', 'CASSIA_VAULT_DIR',
  ]) if (env[name]) out[name] = env[name]!
  return { ...out, ...extra }
}
