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
