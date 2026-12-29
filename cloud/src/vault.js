const encoder = new TextEncoder()
const decoder = new TextDecoder()
const encode = data => {
  let str = ''
  for (let i = 0; i < data.length; i += 8192) str += String.fromCharCode(...data.subarray(i,i+8192))
  return btoa(str).replaceAll('+','-').replaceAll('/','_').replaceAll('=','')
}
const decode = str => Uint8Array.from(atob(str.replaceAll('-','+').replaceAll('_','/')), ch => ch.charCodeAt(0))
export const nonce = () => encode(crypto.getRandomValues(new Uint8Array(32)))
export class Problem extends Error {
  constructor(message, code = 400) { super(message); this.code = code }
}

export async function vault(env) {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(env.DATA_KEY || '') || (env.ADMIN_PASSWORD || '').length < 32)
    throw new Problem('请先用部署工具配置管理口令和加密密钥',503)
  const key = await crypto.subtle.importKey('raw',decode(env.DATA_KEY),'AES-GCM',false,['encrypt','decrypt'])
  const options = (iv,context) => ({name:'AES-GCM',iv,additionalData:encoder.encode(context)})
  return {
    async seal(context, obj) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const bytes = await crypto.subtle.encrypt(options(iv,context),key,encoder.encode(JSON.stringify(obj)))
      return encode(iv) + '.' + encode(new Uint8Array(bytes))
    },
    async open(context, value) {
      const [iv, ciphertext] = value.split('.')
      const bytes = await crypto.subtle.decrypt(options(decode(iv),context),key,decode(ciphertext))
      return JSON.parse(decoder.decode(bytes))
    }
  }
}

export async function checkPassword(expected, actual) {
  if (typeof actual !== 'string') return false
  const digest = v => crypto.subtle.digest('SHA-256',encoder.encode(v))
  const [a,b] = await Promise.all([digest(expected),digest(actual)])
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(a,b)
  return new Uint8Array(a).every((v,i) => v === new Uint8Array(b)[i])
}

// Revision zero keeps the sessions created before password customization valid.
function sessionContext(env,revision) {
  return 'session:' + env.ADMIN_PASSWORD + (revision ? ':'+revision : '')
}
export async function sessionCookie(box, env, login, revision) {
  const ttl = login ? 12 * 3600 : 0
  const id = login ? await box.seal(sessionContext(env,revision),{expires:Date.now()+ttl*1000, sid:nonce()}) : ''
  return '__Host-watch=' + id + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + ttl
}

export async function session(request, box, env, revision) {
  const value = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)__Host-watch=([^;]+)/)?.[1]
  if (!value || value.length > 1024) return null
  try {
    const data = await box.open(sessionContext(env,revision), value)
    if (data.expires > Date.now()) return data.sid
  } catch { /* expired or invalid session */ }
  return null
}
