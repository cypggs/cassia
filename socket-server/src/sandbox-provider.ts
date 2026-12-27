/** Production providers are explicit. Keep the old standalone runtime for development. */
export function sandboxProvider(env: NodeJS.ProcessEnv = process.env): 'cloud' | 'local' | 'dev' {
  const provider = env.SANDBOX_PROVIDER?.trim()
  if (!provider) return env.AGENT_RUNTIME_URL ? 'dev' : 'cloud'
  if (provider !== 'local' && provider !== 'cloud') throw new Error('SANDBOX_PROVIDER 仅支持 cloud / local')
  if (env.AGENT_RUNTIME_URL) throw new Error('使用 SANDBOX_PROVIDER 时请移除开发用的 AGENT_RUNTIME_URL')
  if (provider === 'local' && env.INSFORGE_URL) {
    throw new Error('单机共享容器仅支持单用户，鉴权多用户部署请选 cloud')
  }
  return provider
}

export const LOCAL_ID = 'local-desktop'
export const LOCAL_RUNTIME = '127.0.0.1:18330'
export const LOCAL_ENVD = '127.0.0.1:49983'
export const LOCAL_SCREEN = '127.0.0.1:15901'
