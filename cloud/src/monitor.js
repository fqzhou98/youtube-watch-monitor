import {observe,unavailableComment} from './youtube.js'
import {deliver} from './delivery.js'
import {access} from './google.js'
import {change, ready, kinds, lifetime} from './store.js'
import {Problem} from './vault.js'
import {collectAlerts,resetFailures} from './alerts.js'

async function read(env,tx,kind,latest,previous = tx.c[kind].previous) {
  const {c} = tx
  const task = c[kind]
  const apiKey = kind === 'members' && c.secrets.apiKey
  const options = {apiKey,fetcher:env.fetcher}
  if (!apiKey) options.accessToken = await access(env,tx)
  const target = task.mode === 'latest' ? c.members.target : task.target
  const run = () => observe({kind, target, mode:task.mode, latest},previous,options)
  try { return await run() }
  catch (error) {
    if (error.status !== 401 || apiKey) throw error
    options.accessToken = await access(env,tx,true)
    return run()
  }
}

function record(task,result,now,viaOAuth) {
  resetFailures(task)
  delete task.visibility
  task.previous = result.state
  task.viaOAuth = viaOAuth
  task.successAt = task.checkedAt = new Date(now).toISOString()
  task.summary = result.summary
  task.error = ''
}

function interruptConfirmation(task) {
  if (task.visibility === 'pending') delete task.visibility
  for (const item of task.previous?.missing || []) {
    if (item.pending) item.pending = false
  }
}

// 仅指定评论明确查无结果时进入此分支。保留原基准及最后成功时间。
function trackMissingComment(tx,task) {
  resetFailures(task)
  task.error = ''
  if (task.visibility === 'unavailable') {
    task.summary = '指定评论仍不可见，已保留上次正文'
    return
  }
  if (task.visibility === 'pending') {
    const event = unavailableComment(task.target,task.previous.text)
    tx.events.push({...event,kind:'comment',viaOAuth:true})
    task.visibility = 'unavailable'
    task.summary = '连续两次未找到指定评论，已保留上次正文'
  } else {
    task.visibility = 'pending'
    task.summary = '指定评论暂不可见，下次检查将再次确认'
  }
}

function explanation(e) {
  return e.constructor === Error || e instanceof Problem ? e.message : '读取异常，已保留上次基准'
}

// Switch only after a successful read. The enclosing transaction keeps the
// saved link, baselines and queues intact if membership access is unavailable.
export async function startFollowing(env,tx) {
  const task = tx.c.comment
  if (!ready(tx.c,'comment')) throw new Problem('请先完成 Google 会员授权')
  try {
    const list = await read(env,tx,'members',null,null)
    const result = await read(env,tx,'comment',list.latest,null)
    record(task,result,tx.now,true)
  } catch (e) {
    throw new Problem('未更改监控设置。'+explanation(e))
  }
}

async function check(env,tx) {
  const {c,now} = tx
  let latest
  for (const kind of kinds) {
    const task = c[kind]
    if (task.successAt && now-Date.parse(task.successAt) >= lifetime) {
      delete task.previous
      delete task.visibility
      delete task.successAt
      delete task.summary
    }
    if (!task.enabled || !ready(c,kind)) {
      interruptConfirmation(task)
      resetFailures(task)
      continue
    }
    task.checkedAt = new Date(now).toISOString()
    if (task.mode === 'latest' && c.members.enabled && c.members.error) {
      // The list failed. No comment read took place, so don't count a second failure.
      interruptConfirmation(task)
      task.error = '本轮未能确认最新会员视频，保留上次评论基准'
      continue
    }
    try {
      if (task.mode === 'latest') {
        if (!c.members.enabled) latest = (await read(env,tx,'members',null,null)).latest
        if (!latest) throw new Problem('本轮未能确认最新会员视频，保留上次评论基准')
      }
      const result = await read(env,tx,kind,latest)
      if (kind === 'members') latest = result.latest
      record(task,result,now,kind === 'comment' || !c.secrets.apiKey)
      for (const event of result.events) tx.events.push({...event,kind,viaOAuth:task.viaOAuth})
    } catch (e) {
      if (e.missingComment) {
        trackMissingComment(tx,task)
        continue
      }
      interruptConfirmation(task)
      // Only the API adapters' sanitized messages may be shown to the owner.
      c[kind].error = explanation(e)
      task.failures = (task.failures || 0) + 1
    }
  }
  collectAlerts(tx)
  c.due = Math.floor(now/60000)*60000 + c.interval*60000
}

export async function monitor(env,box,scheduled) {
  await change(env,box,tx => check(env,tx),scheduled)
  // Outbox items become visible only after their new baseline has been committed.
  const due = await env.DB.prepare('SELECT id FROM events WHERE next_ms>0 AND next_ms<=? LIMIT 1').bind(Date.now()).first()
  if (due) {
    try { await change(env,box,tx => deliver(env,box,tx)) }
    catch (e) { if (e.code !== 409) throw e }
  }
}
