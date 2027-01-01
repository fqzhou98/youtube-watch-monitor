import {send} from './push.js'
import {activeAlert} from './alerts.js'

export const channels = ['wechat','email']
export const lifetime = 28 * 86400000
const retryDelays = [60,300,900]
const unknown = '收件状态未知，请核对'
const guard = ' AND EXISTS (SELECT 1 FROM monitor WHERE id=1 AND lease=? AND until_ms>?)'

// 0 表示该渠道没有待发提醒。参数仅来自固定的列名、占位符或常量。
export function nextDue(wechatSql = 'wechat_next', emailSql = 'email_next') {
  return `COALESCE(NULLIF(MIN(${wechatSql},${emailSql}),0),MAX(${wechatSql},${emailSql}))`
}

function receipt(result, attempts, now) {
  if (result.ok) return ['已受理',0]
  if (result.unknown) return [unknown,0]
  if (result.retryable && attempts < retryDelays.length) {
    const delay = Math.max(retryDelays[attempts],result.retryAfterSeconds || 0)
    if (delay * 1000 < lifetime) return ['待重试',now + delay * 1000]
  }
  return ['失败 · ' + result.error,0]
}

function notification({kind,title,body,preview = ''}) {
  const label = '【' + title + '】'
  // v4.0 的内容事件没有预览，重试时沿用当时的正文隐私约定。
  if (!preview && (kind === 'comment' || kind === 'members')) {
    return {title:label,body:label + '\n请在管理页的「最近提醒」查看详情。'}
  }
  return {title:label + preview,body:body ? label + '\n' + body : label}
}

async function deliverChannel(env, tx, row, channel, content) {
  const due = row[channel + '_next']
  if (!due || due > tx.now || !['待发送','待重试'].includes(row[channel])) return
  const other = channel === 'wechat' ? 'email_next' : 'wechat_next'
  const attempts = row[channel + '_attempts']
  const enabled = tx.c[channel] && content !== null
  // 请求可能已被推送服务受理。先移出待发队列，回执丢失时留给用户核对。
  const claimed = await env.DB.prepare(`UPDATE events SET ${channel}=?,${channel}_next=0,
    ${channel}_attempts=${channel}_attempts+?,next_ms=${other}
    WHERE id=? AND ${channel} IN ('待发送','待重试') AND ${channel}_next=? AND ${channel}_attempts=?` + guard)
    .bind(enabled ? unknown : '已取消',Number(enabled),row.id,due,attempts,tx.lease,Date.now()).run()
  if (!enabled || !claimed.meta.changes) return
  const result = await send(channel,tx.c.secrets,notification(content),env.fetcher)
  const [status,next] = receipt(result,attempts,Date.now())
  if (status === unknown) return
  await env.DB.prepare(`UPDATE events SET ${channel}=?,${channel}_next=?,next_ms=${nextDue('?',other)}
    WHERE id=? AND ${channel}=? AND ${channel}_attempts=?` + guard)
    .bind(status,next,next,next,row.id,unknown,attempts+1,tx.lease,Date.now()).run()
}

export async function deliver(env, box, tx) {
  // Keep urgent alerts ahead of older content without bypassing Retry-After.
  const priority = [tx.c.authIncident,tx.c.members?.incident,tx.c.comment?.incident]
  const rows = await env.DB.prepare(`SELECT * FROM events WHERE next_ms>0 AND next_ms<=? AND created>=?
    ORDER BY CASE WHEN id IN (?,?,?) THEN 0 ELSE 1 END,next_ms,rowid LIMIT 3`)
    .bind(tx.now,tx.now-lifetime,...priority.map(id => id || '')).all()
  for (const row of rows.results) {
    const event = await box.open(row.id,row.payload)
    const content = event.kind === 'alert' ? activeAlert(tx.c,event.incident) : event
    // 任一回执写入失败时，等另一渠道完成再释放锁。
    const done = await Promise.allSettled(channels.map(channel => deliverChannel(env,tx,row,channel,content)))
    const failed = done.find(item => item.status === 'rejected')
    if (failed) throw failed.reason
  }
}
