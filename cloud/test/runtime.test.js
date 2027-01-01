import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {Miniflare, convertV4MiniflareOptions} from 'miniflare'

// Construct real workerd requests before responding with fixtures. A Node mock
// alone accepts redirect modes unavailable on older Workers compatibility dates.
const probe = `
import {callback} from './src/google.js'
import {observe} from './src/youtube.js'
import {commentChanges} from './src/comment-changes.js'

export default {
  async fetch() {
    const calls = []
    async function fetcher(url,init) {
      const request = new Request(url,init)
      const path = new URL(request.url).pathname
      calls.push([request.method,path,request.redirect])
      if (path === '/token')
        return Response.json({access_token:'test',refresh_token:'test',expires_in:3600})
      if (path === '/youtube/v3/comments')
        return Response.json({items:[{id:'UgExampleComment.123',snippet:{textDisplay:'example'}}]})
      return Response.json({items:[{contentDetails:{videoId:'example0001'},snippet:{position:0,title:'test'}}]})
    }
    const now = Date.now()
    const redirect = 'https://test.invalid/api/oauth/callback'
    const consent = {redirect,sid:'abc',state:'xyz',expires:now+300000}
    const tx = {c:{consent,secrets:{clientId:'test',clientSecret:'fixture'}},now}
    const auth = await callback({fetcher},tx,'abc',new URL(redirect+'?state=xyz&code=test'))
    const options = {fetcher,accessToken:tx.c.oauth?.access}
    const a = await observe({kind:'members',target:'UUMOabcdefghijklmnopqrstuv'},null,options)
    const b = await observe({kind:'comment',target:'https://www.youtube.com/watch?v=example0001&lc=UgExampleComment.123'},null,options)
    const prefix = '保持原文。'.repeat(40)
    const edit = commentChanges(prefix+'周六 10 点开播',prefix+'周日 9 点半开播')
    return Response.json({auth,calls,firstEvents:a.events.length+b.events.length,preview:edit.preview})
  }
}
`

test('在项目指定的 Workers 兼容日期下完成换取令牌和两项读取，模拟响应不外发', async t => {
  const root = new URL('../',import.meta.url)
  const output = await build({
    stdin:{contents:probe,resolveDir:fileURLToPath(root)},bundle:true,write:false,format:'esm'
  })
  const config = JSON.parse(readFileSync(new URL('wrangler.json',root),'utf8'))
  const mf = new Miniflare(await convertV4MiniflareOptions({workers:[{
    name:'runtime-check',modules:true,compatibilityDate:config.compatibility_date,script:output.outputFiles[0].text
  }]}))
  t.after(() => mf.dispose())
  const r = await mf.dispatchFetch('http://localhost/')
  assert.equal(r.status,200)
  assert.deepEqual(await r.json(),{
    auth:'ok', firstEvents:0, preview:'周六 → 周日 等 2 处',
    calls:[['POST','/token','manual'],['GET','/youtube/v3/playlistItems','manual'],['GET','/youtube/v3/comments','manual']]
  })
})
