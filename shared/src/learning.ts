export type Trial = {
  id: string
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
  enabled: boolean
  running: boolean
  limit: number
  cap: number
  used: number
  history: { matched: number; correct: number; ms: number; tokens: number; calls: number; usd?: number }
  trials: Trial[]
  active?: string
  missingTokens: number
  totalTokens: number
  unmetered: number
  totalUsd?: number
  lastError?: string
}
