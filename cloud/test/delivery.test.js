import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {deliver} from '../src/delivery.js'

function migrate(db, name) {
  db.exec(readFileSync(new URL('../migrations/' + name + '.sql', import.meta.url), 'utf8'))
}

test('从旧版本升级后，已受理的渠道不再发送，待重试渠道沿用剩余次数和退避时间', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db, '0001_init')
  db.exec(`INSERT INTO events (id,created,payload,wechat,email,next_ms,attempts) VALUES
    ('a',1,'encrypted','已受理','待重试',320000,2),
    ('b',2,'encrypted','待发送','未开启',20000,0)`)
  migrate(db, '0002_delivery')
  const rows = db.prepare(`SELECT wechat_next,email_next,next_ms,wechat_attempts,email_attempts,via_oauth
    FROM events ORDER BY id`).all()
  assert.deepEqual(rows.map(row => ({...row})), [
    {wechat_next:0,email_next:320000,next_ms:320000,wechat_attempts:2,email_attempts:2,via_oauth:1},
    {wechat_next:20000,email_next:0,next_ms:20000,wechat_attempts:0,email_attempts:0,via_oauth:1}
  ])
})

function fixture(t, fetcher, event) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db, '0001_init')
  migrate(db, '0002_delivery')
  const now = Date.now()
  const c = {wechat:true,email:true,secrets:{wechatKey:'example-wechat',emailKey:'example-email'}}
  const box = {open: async () => event ?? {title:'评论正文已修改',url:'https://www.youtube.com/watch?v=example0001'}}
  db.prepare(`INSERT INTO events (id,created,payload,wechat,email,next_ms,wechat_next,email_next)
    VALUES ('a',?,'encrypted','待发送','待发送',?,?,?)`).run(now,now,now,now)
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql)
      return {bind: (...p) => ({
        all: () => ({results:statement.all(...p)}),
        run: () => ({meta:statement.run(...p)})
      })}
    }
  }
  function tick(seconds) {
    const lease = crypto.randomUUID()
    const time = now + seconds * 1000
    t.mock.timers.setTime(time)
    db.prepare('UPDATE monitor SET lease=?,until_ms=?').run(lease,time+120000)
    return deliver({DB,fetcher},box,{lease,now:time,c})
  }
  return {db,tick}
}

test('双通道投递新增评论正文，不附带管理页的跳转链接', async t => {
  const event = {kind:'comment',title:'博主新增评论',preview:'今晚八点开始直播',body:'今晚八点开始直播',url:'https://www.youtube.com/watch?v=example0001&lc=UgOwner00008'}
  const bodies = {}
  const {tick} = fixture(t, async (url,init) => {
    if (url.startsWith('https://wx.xtuis.cn/')) bodies.wechat = new URLSearchParams(init.body).get('desp')
    else bodies.email = JSON.parse(init.body).body
    return new Response('success')
  },event)
  await tick(0)
  const expected = '【博主新增评论】\n今晚八点开始直播'
  assert.deepEqual(bodies,{wechat:expected,email:expected})
})

test('升级后旧队列只提示变化类型，保留原有评论正文的可见范围', async t => {
  const event = {kind:'comment',title:'评论正文已修改',body:'变化前\n旧内容\n\n变化后\n新内容',url:'https://www.youtube.com/watch?v=example0001'}
  const sent = []
  const {tick} = fixture(t,async (url,init) => {
    sent.push(decodeURIComponent(init.body))
    return new Response('success')
  },event)
  await tick(0)
  assert.equal(sent.length,2)
  for (const data of sent) {
    assert.match(data,/【评论正文已修改】/)
    assert.doesNotMatch(data,/旧内容|新内容|youtube\.com/)
  }
})

test('微信限流两小时不推迟主邮箱重试，邮件受理后不会随微信重发', async t => {
  let wechat = 0, email = 0
  const {tick} = fixture(t, async url => {
    if (url.startsWith('https://wx.xtuis.cn/')) {
      if (++wechat === 1) return Response.json({retry_after_seconds:7200},{status:429})
    } else if (++email === 1) return new Response('',{status:503})
    return new Response('success')
  })
  await tick(0)
  await tick(59)
  assert.deepEqual({wechat,email},{wechat:1,email:1})
  await tick(60)
  assert.deepEqual({wechat,email},{wechat:1,email:2})
  await tick(7199)
  assert.equal(wechat,1)
  await tick(7200)
  await tick(10800)
  assert.deepEqual({wechat,email},{wechat:2,email:2})
})

test('主邮箱已受理但回执保存失败，重启后保留未知状态，不重复投递', async t => {
  const calls = []
  const {db,tick} = fixture(t, async url => {
    calls.push(new URL(url).hostname)
    return new Response('success')
  })
  db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE ON events WHEN NEW.email='已受理'
    BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END`)
  await assert.rejects(tick(0),/模拟写入失败/)
  db.exec('DROP TRIGGER fail_receipt')
  await tick(180)
  assert.deepEqual(calls.sort(),['api.xtuis.com','wx.xtuis.cn'])
  const event = db.prepare('SELECT * FROM events').get()
  assert.equal(event.wechat,'已受理')
  assert.match(event.email,/未知/)
  assert.equal(event.next_ms,0)
})

test('退避时间从收到限流响应起算，最多重试三次', async t => {
  let requests = 0
  const {tick,db} = fixture(t, async url => {
    if (url.startsWith('https://api.xtuis.com/')) return new Response('success')
    if (++requests === 1) t.mock.timers.tick(5000)
    return Response.json({retry_after_seconds:60},{status:429})
  })
  await tick(0)
  await tick(60)
  assert.equal(requests,1)
  await tick(65)
  await tick(365)
  await tick(1265)
  await tick(5000)
  assert.equal(requests,4)
  assert.match(db.prepare('SELECT wechat FROM events').get().wechat,/失败/)
})

test('处理者失去租约不能发送或改变待发状态，下一轮可正常发送', async t => {
  let requests = 0
  const {db,tick} = fixture(t, async () => {
    requests++
    return new Response('success')
  })
  db.exec(`CREATE TRIGGER change_owner AFTER UPDATE OF lease ON monitor WHEN NEW.lease!='other'
    BEGIN UPDATE monitor SET lease='other'; END`)
  await tick(0)
  assert.equal(requests,0)
  db.exec('DROP TRIGGER change_owner')
  await tick(60)
  assert.equal(requests,2)
})

test('推送超时只标记对应渠道未知，另一个渠道的回执仍生效', async t => {
  let requests = 0
  const {db,tick} = fixture(t, async url => {
    requests++
    if (url.startsWith('https://wx.xtuis.cn/')) throw new Error('network error ' + url)
    return new Response('success')
  })
  await tick(0)
  await tick(180)
  assert.equal(requests,2)
  const row = db.prepare('SELECT * FROM events').get()
  assert.match(row.wechat,/未知/)
  assert.doesNotMatch(row.wechat,/example-wechat/)
  assert.equal(row.email,'已受理')
  assert.equal(row.next_ms,0)
})
