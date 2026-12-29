import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {passwordIssue, passwordProof, newSalt} from '../public/password.js'

test('密码设置只有一套长度规则，原生表单不会提前拦截输入', () => {
  const html = readFileSync(new URL('../public/index.html',import.meta.url),'utf8')
  for (const id of ['new-password','confirm-password']) {
    const field = html.match(new RegExp('<input id="'+id+'"[^>]*>'))?.[0]
    assert.ok(field)
    assert.doesNotMatch(field,/minlength|pattern=/i)
    assert.match(field,/required/)
  }
})

test('新密码的边界提示支持 9 个字符和中文，不改变实际用于登录的密码',async () => {
  assert.match(passwordIssue('a'.repeat(7)),/还差 1 个字符/)
  assert.match(passwordIssue(' '.repeat(9)),/空格|空白/)
  assert.equal(passwordIssue('a'.repeat(8)),'')
  assert.equal(passwordIssue('b'.repeat(9)),'')
  assert.equal(passwordIssue('模拟密码仅供测试用'),'')
  assert.equal(passwordIssue('w'.repeat(128)),'')
  assert.match(passwordIssue('w'.repeat(129)),/128/)
  const salt = newSalt()
  assert.notEqual(await passwordProof('a'.repeat(9),salt),await passwordProof('a'.repeat(9)+' ',salt))
})
