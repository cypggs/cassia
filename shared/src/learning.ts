export type Trial = {
  id: string
  method?: 'guard' | 'parser'
  rawBlind?: number
  realTotal?: number
  realPassed?: number
  version: string
  at: number
  status: 'running' | 'rejected' | 'active' | 'retired' | 'withdrawn' | 'error'
  reason: string
  bytes: number
  dev: number
  devTotal: number
  blind?: number
  blindTotal?: number
  elapsedMs: number
  tokens?: number
  usd?: number
  hits: number
  fallbacks: number
  hitMs: number
}
export type LearningState = {
  manage?: boolean
  evidence?: {
    patterns: {
      tools: string[]
      runs: number
      ms: number
      tokens: number
      metered: number
      calls: number
      failed: number
      retries: number
      waitMs: number
    }[]
    pairs: number
    beforeMs: number
    afterMs: number
    beforeCalls: number
    afterCalls: number
    beforeTokens: number
    afterTokens: number
    unmetered: number
    checked: number
    correct: number
    previousCorrect: number
    pairedCorrect: number
  }
  enabled: boolean
  running: boolean
  limit: number
  cap: number
  used: number
  history: { matched: number; correct: number; ms: number; tokens: number; calls: number; usd?: number }
  trials: Trial[]
  active?: string
  missingTokens: number
  researchMs: number
  totalTokens: number
  unmetered: number
  totalUsd?: number
  lastError?: string
}
