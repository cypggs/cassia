// Applied only to the events of our synthetic inventory test. Export no raw replies.
export function gradeTurn(events, expected, old) {
  const visible = (e) => e.type === 'chat' && e.sender === 'assistant' && e.content?.trim()
  const answers = events.filter((e) => visible(e) && !e.origin)
  const text = answers.at(-1)?.content.trim()
  const value = text?.match(/^[0-9]+$/)
  const checks = {
    value: !text ? 'unknown' : value ? (Number(text) === expected ? 'pass' : 'fail') : 'unknown',
    format: !text ? 'unknown' : value ? 'pass' : 'fail',
    singleReply: answers.length === 1 ? 'pass' : answers.length ? 'fail' : 'unknown',
  }
  if (old !== undefined) {
    const steer = events.findIndex((e) => e.type === 'chat' && e.sender === 'user' && e.steer)
    const later = steer < 0 ? [] : events.slice(steer + 1).filter(visible)
    checks.afterCorrection = !later.length
      ? 'unknown'
      : later.at(-1) === answers.at(-1) && Number(text) === expected && value
        ? 'pass'
        : 'fail'
    checks.noStaleNumber = later.some((e) => e.content.trim() === String(old))
      ? 'fail'
      : later.length && later.every((e) => /^[0-9]+$/.test(e.content.trim()))
        ? 'pass'
        : 'unknown'
  }
  return checks
}

export function restoredHistory(before, after) {
  const chats = (list) =>
    list.filter((e) => e.type === 'chat').map((e) => [e.id, e.sender, e.content, !!e.steer])
  return chats(before).length > 0 && JSON.stringify(chats(before)) === JSON.stringify(chats(after))
}

// Only this invocation's new, fully measured, ungraded side session is disposable.
// Fail safe if a user joined the session or a delayed turn is still in flight.
export function disposable(created, history, rows, recorded, sent) {
  if (
    !created ||
    history?.session?.id !== created ||
    history.session.kind !== 'side' ||
    history.session.protected ||
    history.session.agentStatus === 'running' ||
    !recorded.length
  )
    return false
  const users = history.events.filter((e) => e.type === 'chat' && e.sender === 'user')
  return (
    users.length === sent.length &&
    users.every((e, i) => e.content === sent[i] && !e.attachments?.length) &&
    rows.length === recorded.length &&
    rows.every(
      (r) =>
        r.session === created &&
        recorded.includes(r.id) &&
        r.state !== 'live' &&
        r.verdict === 'unknown' &&
        !r.checks &&
        !r.cohort,
    )
  )
}

// Only the fixed arithmetic exercise emits a replay fixture. Never export arbitrary chat text.
export function numericEvidence(events, expected, old) {
  const order = []
  for (const e of events.filter((e) => e.type === 'chat')) {
    if (e.sender === 'user' && e.steer) order.push('steer')
    if (e.sender !== 'assistant' || !e.content?.trim()) continue
    if (e.origin || ![String(expected), ...(old == null ? [] : [String(old)])].includes(e.content.trim()))
      return null
    order.push(Number(e.content.trim()))
  }
  return order
}
