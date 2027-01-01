import test from 'node:test'
import assert from 'node:assert/strict'
import {commentChanges} from '../src/comment-changes.js'

test('直播时间换了位置时合并成一次替换，保留换行和原句', () => {
  const before = '今晚 8 点直播，主题是如何拍好城市夜景。\n大家想看哪些场景？欢迎留言。'
  const after = '今晚直播改到 8 点半，主题还是城市夜景。\n我会加讲手持拍摄和长曝光，结束后保留回放。'
  const {preview,body} = commentChanges(before,after)
  assert.match(preview,/^8 点直播 → 直播改到 8 点半/)
  assert.ok(body.replaceAll(/[【】]/g,'').endsWith('修改前\n'+before+'\n\n修改后\n'+after))
})

test('明确说明纯新增、纯删除，不拆开否定词、百分数和表情', () => {
  for (const [before,after,preview] of [
    ['周末见。','周末见，雨天顺延。','新增「雨天顺延」'],
    ['周末见，雨天顺延。','周末见。','删除「雨天顺延」'],
    ['可参加','不可参加','可 → 不可'],
    ['占比 12.5%','占比 13.5%','12.5% → 13.5%'],
    ['活动费用 1,000 元','活动费用 1,500 元','1,000 → 1,500'],
    ['到场 👩‍👧','到场 👩‍👦','👩‍👧 → 👩‍👦'],
    ['套餐 1️⃣','套餐 3️⃣','1️⃣ → 3️⃣']
  ]) assert.equal(commentChanges(before,after).preview,preview)
})

test('长编号的改动不能被标题省略号吞掉，空格增删也可见', () => {
  const head = '报名码 '+'a'.repeat(14000)
  const {body,preview} = commentChanges(head+'x',head+'y')
  assert.equal(preview,'x → y')
  assert.ok(body.endsWith('修改前\n'+head+'【x】\n\n修改后\n'+head+'【y】'))
  assert.equal(commentChanges('今晚开始','今晚 开始').preview,'新增「空格」')
})

test('长文多处更改时摘要限五条，其余仍在两份全文标注', () => {
  const a = Array.from({length:8},(_,i)=>'第'+i+'组 15:30 集合。').join('\n')
  const b = a.replaceAll('15:30','16:00')
  const {body,preview} = commentChanges(a,b)
  assert.equal(preview,'15:30 → 16:00 等 8 处')
  assert.equal(body.match(/• /g).length,5)
  assert.match(body,/另有 3 处/)
  assert.equal(body.match(/【15:30】/g).length,8)
  assert.equal(body.match(/【16:00】/g).length,8)
})

test('多行列表共用相同开头时，按完整行标注中间的新增或删除', () => {
  const a = '时间：10:00 开场\n时间：11:00 结尾'
  const b = '时间：10:00 开场\n时间：10:30 介绍\n时间：11:00 结尾'
  const added = commentChanges(a,b)
  assert.equal(added.preview,'新增「时间：10:30 介绍」')
  assert.ok(added.body.endsWith('修改后\n时间：10:00 开场\n【时间：10:30 介绍】\n时间：11:00 结尾'))
  assert.equal(commentChanges(b,a).preview,'删除「时间：10:30 介绍」')
})

test('大段重新换行不会淹没真正的时间变化', () => {
  const groups = Array.from({length:40},(_,i)=>'第'+(i+1)+'组报名确认。')
  const {preview,body} = commentChanges(groups.join(' ')+' 原定 19:30 开播。',groups.join('\n')+' 原定 20:15 开播。')
  assert.equal(preview,'19:30 → 20:15')
  assert.ok(body.includes(groups.join('\n')+' 原定 【20:15】 开播。'))
})

test('整段重写限制摘要开销，保留完整修改前后文及共同结尾', () => {
  const a = '甲'.repeat(14990), b = '乙'.repeat(14990)
  const {body,preview} = commentChanges(a+'。谢谢',b+'。谢谢')
  assert.match(body,/^大段改动\n/)
  assert.ok(preview.length <= 36 && preview.includes('… → '))
  assert.ok(body.length < a.length+b.length+200)
  assert.ok(body.endsWith('修改前\n【'+a+'】。谢谢\n\n修改后\n【'+b+'】。谢谢'))
})
