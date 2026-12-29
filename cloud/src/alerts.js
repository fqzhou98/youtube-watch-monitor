// Alerts share the encrypted outbox, but never include provider responses,
// account identifiers or YouTube content in the message.
export const alertThreshold = 3
const tasks = ['members','comment']
const needsGoogle = (c,kind) => kind === 'comment' || !c.secrets.apiKey

export function resetFailures(task) {
  delete task.failures
  delete task.incident
}

function describe(c,auth,failed) {
  const parts = []
  if (auth.length) {
    parts.push('Google 授权已失效。请打开监控助手，在「Google 接入」中重新授权会员账号。')
  }
  if (failed.length) {
    parts.push('连续 ' + alertThreshold + ' 次检查失败。请打开监控助手查看任务错误，核对目标和访问权限。')
  }
  const affected = new Set([...auth,...failed])
  if (affected.has('members') && c.comment.enabled && c.comment.mode === 'latest') affected.add('comment')
  const names = tasks.filter(key => affected.has(key)).map(key => key === 'members' ? '会员新视频' : '评论监控')
  const title = auth.length ? 'Google 授权失效' : '连续 ' + alertThreshold + ' 次检查失败'
  return {title,body:'受影响的任务：' + names.join('、') + '。\n' + parts.join('\n')}
}

const blocked = c => tasks.filter(k => c[k].enabled && needsGoogle(c,k) && c.lostAt != null)

// Run once per completed check, inside the same commit as the observations.
export function collectAlerts(tx) {
  const {c} = tx
  const unavailable = blocked(c)
  for (const key of unavailable) resetFailures(c[key])
  const auth = c.authIncident ? [] : unavailable
  const failed = tasks.filter(k => c[k].enabled && !c[k].incident && c[k].failures >= alertThreshold)
  if (!auth.length && !failed.length) return
  const incident = crypto.randomUUID()
  if (auth.length) c.authIncident = incident
  for (const key of failed) c[key].incident = incident
  tx.events.unshift({
    kind:'alert',viaOAuth:false,incident,...describe(c,auth,failed)
  })
}

// A queued retry can outlive a failure. Rebuild the message for just the
// original tasks still affected, or cancel it if none are outstanding.
export function activeAlert(c,incident) {
  if (!incident) return null
  const auth = c.authIncident === incident ? blocked(c) : []
  const failed = tasks.filter(k => c[k].enabled && c[k].incident === incident)
  return auth.length || failed.length ? describe(c,auth,failed) : null
}
