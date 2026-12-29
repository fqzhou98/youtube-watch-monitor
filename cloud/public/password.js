// The expensive part is performed on the owner's device. The server stores
// only a keyed verifier, never the password or the password-equivalent proof.
const utf8 = new TextEncoder()
const minimum = 8
const maximum = 128
export const passwordHint = `可用 ${minimum} 至 ${maximum} 个字符，建议使用至少 15 个字符的独立密码。`

// Count code points for the hint only. Never trim the actual password.
export function passwordIssue(value) {
  if ([...value].length > maximum) return `新密码最多 ${maximum} 个字符。`
  const length = [...value.trim()].length
  if (!length) return '新密码不能为空或全是空格。'
  if (length >= minimum) return ''
  const note = value.trim() === value ? '' : '首尾空格不计入最短长度。'
  return `最少 ${minimum} 个字符，还差 ${minimum - length} 个字符。${note}`
}

export function newSalt() {
  return hex(crypto.getRandomValues(new Uint8Array(24)))
}
function hex(bytes) {
  return Array.from(bytes,n => n.toString(16).padStart(2,'0')).join('')
}
export async function passwordProof(password,salt) {
  if (!salt) return password // first login uses the 256-bit deployment credential
  if (!/^[a-f0-9]{48}$/.test(salt)) throw new Error('请刷新页面重新登录')
  const key = await crypto.subtle.importKey('raw',utf8.encode(password),'PBKDF2',false,['deriveBits'])
  const bits = await crypto.subtle.deriveBits({
    name:'PBKDF2',hash:'SHA-256',salt:utf8.encode(salt),iterations:600000
  },key,256)
  return hex(new Uint8Array(bits))
}
