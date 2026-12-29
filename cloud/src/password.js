import {Problem,checkPassword} from './vault.js'

const encode = value => new TextEncoder().encode(value)
const validProof = proof => typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof)

export async function loginState(env) {
  const row = await env.DB.prepare('SELECT revision,salt,verifier FROM admin_login WHERE id=1').bind().first()
  if (!row) throw new Problem('请先应用登录设置迁移',503)
  return row
}

async function tag(env,salt,proof) {
  const key = await crypto.subtle.importKey('raw',encode(env.ADMIN_PASSWORD),
    {name:'HMAC',hash:'SHA-256'},false,['sign'])
  const data = await crypto.subtle.sign('HMAC',key,encode('youtube-watch:password:v1:'+salt+':'+proof))
  return btoa(String.fromCharCode(...new Uint8Array(data)))
}

export async function matches(env,row,proof) {
  if (!row.revision) return checkPassword(env.ADMIN_PASSWORD,proof)
  return validProof(proof) && await checkPassword(row.verifier,await tag(env,row.salt,proof))
}

export async function changePassword(env,row,input,recovery) {
  const verified = recovery
    ? await checkPassword(env.ADMIN_PASSWORD,input.recoveryKey)
    : await matches(env,row,input.currentPassword)
  if (!verified) throw new Problem(recovery ? '原始管理口令不正确' : '当前密码不正确')
  if (!validProof(input.newPassword) || typeof input.salt !== 'string'
    || !/^[a-f0-9]{48}$/.test(input.salt) || row.salt === input.salt)
    throw new Problem('请刷新页面，重新输入新密码')
  const verifier = await tag(env,input.salt,input.newPassword)
  const result = await env.DB.prepare(
    'UPDATE admin_login SET revision=revision+1,salt=?,verifier=? WHERE id=1 AND revision=?'
  ).bind(input.salt,verifier,row.revision).run()
  if (!result.meta.changes) throw new Problem('密码设置已改变，请重新登录',409)
  return row.revision+1
}
