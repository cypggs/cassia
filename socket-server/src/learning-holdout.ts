/** Blind holdout suite for the cassia_insights op=summary compiler; labels come from the generation spec, never from re-parsing text. */
export type HoldoutExpected = {
  current?: true
  source?: 'schedule'
  days?: 1 | 7 | 30
  fields: string[]
}
export type HoldoutCase = { text: string; expected: HoldoutExpected | null }
const ALL = [
  'n',
  'ended',
  'failed',
  'interrupted',
  'judged',
  'passed',
  'tools',
  'errors',
  'tokens',
  'p50',
  'p95',
]
const SAFE_N = ['failed', 'judged', 'passed', 'tools', 'errors', 'p50', 'p95'] // safe to pair with 'n'
const ADV = [
  '请',
  '麻烦',
  '帮我',
  '现在请',
  '直接',
  '顺便',
  '我要',
  '我想',
  '立刻',
  '马上',
  '抽空',
  '顺带',
  '记得',
  '务必',
  '最好',
  '只需',
  '优先',
  '照旧',
  '照常',
  '接着',
]
const ONLY = ['只回复整数', '只返回整数', '只回复数字', '只返回数字']
const SEP = ['、', ',', '，', ' ']
const DAYS: (1 | 7 | 30)[] = [1, 7, 30]
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function sample<T>(r: () => number, xs: T[], n: number): T[] {
  const pool = [...xs]
  const out: T[] = []
  while (out.length < n && pool.length) out.push(pool.splice((r() * pool.length) | 0, 1)[0])
  return out
}
type Spec = {
  scope: 'current' | 'schedule'
  days: 1 | 7 | 30 | null
  fields: string[]
  sep: string
  only: string
  order: number
}

function renderPos(s: Spec): string {
  const adv = ADV[s.order % ADV.length] // distinct adverb per slot => 20 texts always differ
  const scope = s.scope === 'current' ? 'current=true' : 'source=schedule'
  const d = s.days == null ? '' : `,days=${s.days}`
  const f = s.fields.join(s.sep)
  switch (s.order % 4) {
    case 0:
      return `${adv}调用一次 cassia_insights，op=summary，${scope}${d}，看 ${f}，${s.only}。`
    case 1:
      return `${adv}用 cassia_insights 查一次：op=summary${d}，范围 ${scope}，指标 ${f}，${s.only}。`
    case 2:
      return `op=summary${d}，${scope}，${adv}只调一次 cassia_insights，按顺序给出 ${f}，${s.only}，别的不要。`
    default:
      return `${adv}对 cassia_insights 只调用一次（op=summary${d}，${scope}），统计 ${f}，${s.only}。`
  }
}
// Each entry is one distinct structural violation; label is always null.
const NEGS: ((adv: string, sep: string, fields: string[]) => string)[] = [
  (a, s, f) =>
    `${a}调用一次 cassia_insights，op=summary，current=true，source=schedule，看 ${f.join(s)}，只回复整数。`,
  (a, s, f) => `${a}调用一次 cassia_insights，op=summary，current=true，看 latency${s}${f[0]}，只回复整数。`,
  (a, s, f) =>
    `${a}调用一次 cassia_insights，op=summary 再 op=trace，current=true，看 ${f.join(s)}，只回复整数。`,
  (a, s, f) => `${a}调用一次 cassia_insights，op=list，current=true，看 ${f.join(s)}，只回复整数。`,
  (a, s, f) => `${a}调用一次 cassia_insights，current=true，看 ${f.join(s)}，只回复整数。`,
  (a, s, f) =>
    `${a}调用一次 cassia_insights，op=summary，current=true，看 ${f.join(s)}，回复整数并注明指标名。`,
  (a, s, f) =>
    `${a}调用一次 cassia_insights，op=summary，current=true，days=14，看 ${f.join(s)}，只回复整数。`,
  (a, s, f) => `${a}调用一次 cassia_insights，op=summary，current=true，看 ${f[0]}${s}${f[0]}，只回复整数。`,
  (a, s, f) => `${a}调用一次 cassia_insights，op=summary，current=true，看 ${f[0]}，只回复整数。`,
  (a, s, f) =>
    `${a}调用一次 cassia_insights，op=summary，current=true，days = 7，看 ${f.join(s)}，只回复整数。`,
  (a, s, f) => `${a}调用两次 cassia_insights，op=summary，current=true，看 ${f.join(s)}，只回复整数。`,
  (a, s, f) =>
    `${a}调用一次 cassia_insights 和 git_status，op=summary，current=true，看 ${f.join(s)}，只回复整数。`,
]

export function holdout(seed: number): HoldoutCase[] {
  const r = rng(seed)
  const out: HoldoutCase[] = []
  for (let i = 0; i < 20; i++) {
    // 'n' may not pair with ended/interrupted/tokens (substring collision).
    const fields =
      r() < 0.35
        ? ['n', ...sample(r, SAFE_N, 1 + ((r() * 4) | 0))]
        : sample(
            r,
            ALL.filter((f) => f !== 'n'),
            2 + ((r() * 4) | 0),
          )
    const spec: Spec = {
      scope: r() < 0.5 ? 'current' : 'schedule',
      days: r() < 0.4 ? DAYS[(r() * DAYS.length) | 0] : null,
      fields,
      sep: SEP[(r() * SEP.length) | 0],
      only: ONLY[(r() * ONLY.length) | 0],
      order: i,
    }
    const scopePart =
      spec.scope === 'current' ? ({ current: true } as const) : ({ source: 'schedule' } as const)
    const expected: HoldoutExpected = {
      ...scopePart,
      ...(spec.days != null ? { days: spec.days } : {}),
      fields: [...spec.fields],
    }
    out.push({ text: renderPos(spec), expected })
  }
  for (let i = 0; i < 12; i++) {
    out.push({
      text: NEGS[i](ADV[(i * 7) % ADV.length], SEP[i % SEP.length], sample(r, ALL, 2 + ((r() * 3) | 0))),
      expected: null,
    })
  }
  return out
}
