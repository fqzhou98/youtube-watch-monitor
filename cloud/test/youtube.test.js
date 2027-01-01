import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTarget, observe } from '../src/youtube.js';

const list = 'UUMOabcdefghijklmnopqrstuv';
const members = { kind: 'members', target: 'https://www.youtube.com/playlist?list=' + list };
const id = 'UgExampleComment.123';
const comment = { kind: 'comment', target: 'https://www.youtube.com/watch?v=example0001&lc=' + id };

test('仅接受会员列表和指定评论，移除分享参数、拒绝外站和歧义链接', () => {
  assert.equal(normalizeTarget('members', list), members.target);
  assert.equal(normalizeTarget('members', members.target + '&index=10'), members.target);
  assert.equal(normalizeTarget('comment', 'https://youtu.be/example0001?si=abc&lc=' + id), comment.target);
  assert.equal(normalizeTarget('comment', comment.target + '&t=15'), comment.target);
  for (const invalid of [list.replace('UUMO', 'UU'), 'https://youtu.be/abc', members.target + '&list=' + list,
    members.target.replace('youtube.com', 'youtube.com.example.org'), members.target.replace('https:', 'http:')]) {
    assert.throws(() => normalizeTarget('members', invalid));
  }
  for (const invalid of ['https://youtube.com/watch?v=example0001', comment.target + '&lc=another12345',
    comment.target.replace('youtube.com', 'youtube.com@other.test'), comment.target.replace(id, 'x')]) {
    assert.throws(() => normalizeTarget('comment', invalid));
  }
  assert.throws(() => normalizeTarget('unknown', comment.target));
});

function page(ids, nextPageToken, start = 0) {
  return Response.json({
    items: ids.map((videoId, i) => ({
      snippet: { position: start + i, title: '会员视频 ' + videoId },
      contentDetails: { videoId }
    })),
    nextPageToken
  });
}

const a = 'example0001', b = 'example0002', c = 'example0003', d = 'example0004';

const owner = 'UCabcdefghijklmnopqrstuv';
const top = (id, textDisplay, author = owner, video = a) => ({
  snippet: {videoId:video,channelId:owner,topLevelComment:{id,snippet:{
    authorChannelId:{value:author},textDisplay,authorDisplayName:'同名用户'
  }}}
});
const auto = (previous, fetcher, latest = {videoId:a,ownerId:owner}) =>
  observe({kind:'comment',mode:'latest',target:members.target,latest}, previous,
    {accessToken:'member-token',apiKey:'unused-key',fetcher});

test('博主修改长评论时，标题和首段直接给出末尾的改动，基准保留未标注的正文', async () => {
  const scan = (state, text) => auto(state, () => Response.json({items:[top('author00001',text)]}));
  const start = '这段说明保持不变。\n'.repeat(1400);
  const first = await scan(null,start + '开始时间 19:30。');
  const result = await scan(first.state,start + '开始时间 20:15。');
  const [edit] = result.events;
  assert.equal(edit.title,'博主修改评论');
  assert.equal(edit.preview,'19:30 → 20:15');
  assert.ok(edit.body.startsWith('1 处改动\n• 19:30 → 20:15\n\n'));
  assert.ok(edit.body.endsWith('修改前\n'+start+'开始时间 【19:30】。\n\n修改后\n'+start+'开始时间 【20:15】。'));
  assert.equal(result.state.comments[0].text,start + '开始时间 20:15。');
  assert.deepEqual((await scan(result.state,start+'开始时间 20:15。')).events,[]);
});

test('指定评论在同一句修改多个地方，标题显示第一处，正文突出日期、时间、地点和新增文字', async () => {
  const scan = (previous,text) => observe(comment,previous,{accessToken:'test',fetcher:()=>reply(text)});
  const before = await scan(null,'本周六上午 10 点在东门集合。');
  const [edit] = (await scan(before.state,'本周日上午 9 点半在南门集合，雨天顺延。')).events;
  assert.equal(edit.preview,'周六 → 周日 等 4 处');
  assert.equal(edit.body,[
    '4 处改动','• 周六 → 周日','• 10 点 → 9 点半','• 东门 → 南门','• 新增「雨天顺延」','',
    '修改前','本【周六】上午 【10 点】在【东门】集合。','',
    '修改后','本【周日】上午 【9 点半】在【南门】集合【，雨天顺延】。'
  ].join('\n'));
});

test('自动跟随遇到错误视频、跨频道或截断页保留原记录，短暂不可见的评论恢复后不重复提醒', async () => {
  const item = top('author00001','第一条');
  const first = await auto(null,() => Response.json({items:[item]}));
  const gone = await auto(first.state,() => Response.json({items:[]}));
  assert.deepEqual(gone.events,[]);
  const visible = await auto(gone.state,() => Response.json({items:[item]}));
  assert.deepEqual(visible.events,[]);
  const wrong = top('author00001','其他频道');
  wrong.snippet.channelId = 'UC' + 'z'.repeat(22);
  for (const invalid of [wrong,top('author00001','旧视频',owner,b)]) {
    await assert.rejects(auto(first.state,() => Response.json({items:[invalid]})), /不匹配/);
  }
  let pages = 0;
  await assert.rejects(auto(first.state,() => Response.json({
    items:[item],nextPageToken:'page'+(++pages)
  })), /500/);
  assert.equal(pages,5);
  assert.deepEqual((await auto(first.state,() => Response.json({items:[item]}))).events,[]);
});

test('同视频连续两次完整扫描才报一次不可见，保留原文，旧缺失记录和切换视频不补报', async () => {
  const item = top('author00001','上次公告');
  const empty = () => Response.json({items:[]});
  const first = await auto(null, () => Response.json({items:[item]}));
  const once = await auto(first.state, empty);
  assert.deepEqual(once.events, []);
  const absent = await auto(once.state, empty);
  assert.equal(absent.events.length, 1);
  assert.equal(absent.events[0].title, '评论不可见');
  assert.match(absent.events[0].body, /上次公告/);
  assert.match(absent.summary, /不可见 1 条/);
  assert.deepEqual((await auto(absent.state, empty)).events, []);
  const restored = await auto(absent.state, () => Response.json({items:[item]}));
  assert.deepEqual(restored.events, []);
  assert.deepEqual((await auto(once.state, empty, {videoId:b,ownerId:owner})).events, []);
  const legacy = {...first.state,comments:[],missing:first.state.comments};
  assert.deepEqual((await auto(legacy, empty)).events, []);
  const unidentified = top('author00001','上次公告');
  delete unidentified.snippet.topLevelComment.snippet.authorChannelId;
  await assert.rejects(auto(once.state, () => Response.json({items:[unidentified,top('author00002','公告')]})), /作者/);
});

test('按会员列表第一项找博主，翻页只收本人一级评论，忽略同名观众和回复', async () => {
  const listRead = await observe(members,null,{accessToken:'member-token',fetcher:() => Response.json({
    items:[{snippet:{position:0,title:'首项',videoOwnerChannelId:owner},contentDetails:{videoId:a}}]
  })});
  assert.equal(listRead.latest.videoId,a);
  assert.equal(listRead.latest.ownerId,owner);
  const viewer = top('viewer00100','应忽略的观众评论','UC0000000000000000000000');
  viewer.replies = {comments:[top('reply000123','忽略回复').snippet.topLevelComment]};
  const scan = (before, text) => auto(before,(url,options) => {
    const query = new URL(url);
    assert.equal(query.pathname,'/youtube/v3/commentThreads');
    assert.equal(query.searchParams.get('videoId'),a);
    assert.equal(query.searchParams.get('order'),'time');
    assert.equal(new Headers(options.headers).get('Authorization'),'Bearer member-token');
    assert.equal(options.method,'GET');
    return Response.json(query.searchParams.has('pageToken')
      ? {items:[top('author00001',text)]}
      : {items:[viewer,top('author00002','第二条')],nextPageToken:'next'});
  });
  const first = await scan(null,'正文 A');
  assert.equal(first.state.comments.length,2);
  assert.match(first.summary,/已检查 3 条一级评论/);
  const viewersOnly = await auto(null,() => Response.json({items:[viewer,viewer]}));
  assert.match(viewersOnly.summary,/已检查 1 条一级评论.*等待博主/);
  assert.doesNotMatch(JSON.stringify(viewersOnly),/viewer00100|应忽略/);
  assert.deepEqual(first.events,[]);
  assert.doesNotMatch(JSON.stringify(first),/忽略|同名用户|member-token/);
  const changed = await scan(first.state,'正文 B');
  assert.equal(changed.events.length,1);
  assert.match(changed.events[0].url,/v=example0001&lc=author00001$/);
  assert.deepEqual((await scan(changed.state,' 正文   B ')).events,[]);
});

test('丢失所有作者频道信息时，不能把无法识别当作没有博主发言', async () => {
  const hidden = top('author00001','无作者编号');
  delete hidden.snippet.topLevelComment.snippet.authorChannelId;
  await assert.rejects(auto(null,() => Response.json({items:[hidden]})),/作者/);
  const none = await auto(null,() => Response.json({items:[]}));
  assert.match(none.summary,/已检查 0 条一级评论/);
});

test('第一次会员读取只建基准，优先用服务端密钥，官方请求不带 URL 凭据', async () => {
  let query, init;
  const first = await observe(members, null, {
    apiKey: 'test-key', accessToken: 'test-token',
    fetcher: async (url, options) => {
      query = new URL(url);
      init = options;
      return page([b, a], 'next');
    }
  });
  assert.equal(query.origin + query.pathname, 'https://youtube.googleapis.com/youtube/v3/playlistItems');
  assert.equal(query.searchParams.get('playlistId'), list);
  assert.equal(query.searchParams.get('part'), 'snippet,contentDetails');
  assert.equal(query.searchParams.get('maxResults'), '50');
  assert.equal(query.searchParams.has('pageToken'), false);
  assert.equal(query.searchParams.has('key'), false);
  assert.equal(new Headers(init.headers).get('x-goog-api-key'), 'test-key');
  assert.equal(new Headers(init.headers).has('Authorization'), false);
  assert.equal(init.redirect, 'manual');
  assert.deepEqual(first.events, []);
  assert.match(first.summary, /基准/);
  assert.doesNotMatch(JSON.stringify(first.state), /test-key|test-token|会员视频/);
});

test('只提醒首个已知视频之前的新编号，静默收录历史补录并忽略排序变化及重复条目', async () => {
  const scan = (ids, before, task = members) => observe(task, before, {
    accessToken: 'test-token', fetcher: () => page(ids)
  });
  const first = await scan([b, a]);
  const changed = await scan([d, d, b, c, a], first.state);
  assert.deepEqual(changed.events, [{
    title: '会员新视频', body: '会员视频 example0004', preview: '会员视频 example0004',
    url: 'https://www.youtube.com/watch?v=example0004'
  }]);
  assert.deepEqual((await scan([c, d, b, a], changed.state)).events, []);
  const switched = await scan([d, b], first.state, { kind: 'members', target: list + 'A' });
  assert.deepEqual(switched.events, []);
  assert.match(switched.summary, /基准/);
});

test('只为上新视频批量查询中文标题，按编号匹配，未提供或查询失败时用原题', async () => {
  const calls = [];
  const scan = (previous, ids, fail = false) => observe(members,previous,{
    accessToken:'member-token',
    fetcher: url => {
      const request = new URL(url);
      if (request.pathname.endsWith('/playlistItems')) return Response.json({
        items:ids.map((videoId,position) => ({contentDetails:{videoId},snippet:{position,title:'Original '+position}}))
      });
      calls.push([request.pathname,request.searchParams.get('part'),request.searchParams.get('id')]);
      if (fail) return new Response('',{status:503});
      return Response.json({items:[
        {id:c,localizations:{'zh-Hant':{title:'繁體片名'},'zh-Hans':{title:'中文片名'}}},
        {id:b,localizations:{ja:{title:'日本語タイトル'}}},
        {id:d,localizations:{'zh-TW':{title:'繁體標題'}}}
      ]});
    }
  });
  const first = await scan(null,[a]);
  assert.deepEqual(calls,[]);
  const next = await scan(first.state,[b,c,a]);
  assert.deepEqual(calls,[['/youtube/v3/videos','localizations',b+','+c]]);
  assert.deepEqual(next.events.map(event => event.body),['Original 0','中文片名']);
  assert.equal(next.events[1].preview,'中文片名');
  assert.equal((await scan(next.state,[d,b,c,a])).events[0].body,'繁體標題');
  assert.equal((await scan(next.state,[d,b,c,a],true)).events[0].body,'Original 0');
});

test('找不到历史编号时翻页，最多三页。找不到交集时保留基准', async () => {
  const first = await observe(members, null, { accessToken: 'test-token', fetcher: () => page([a]) });
  const visited = [];
  const next = await observe(members, first.state, {
    accessToken: 'test-token', fetcher: (url, init) => {
      if (new URL(url).pathname.endsWith('/videos')) return Response.json({items:[]});
      const token = new URL(url).searchParams.get('pageToken');
      visited.push([token, new Headers(init.headers).get('Authorization')]);
      return token ? page([b, a], 'more', 1) : page([c], 'next');
    }
  });
  assert.deepEqual(visited, [[null, 'Bearer test-token'], ['next', 'Bearer test-token']]);
  assert.deepEqual(next.events.map(e => e.body), ['会员视频 example0003', '会员视频 example0002']);
  let pages = 0;
  await assert.rejects(observe(members, first.state, {
    apiKey: 'test-key', fetcher: () => page([[d, c, b][pages]], 'page' + (pages + 1), pages++)
  }), /重叠|交集/);
  assert.equal(pages, 3);
  assert.equal((await observe(members, first.state, {
    apiKey: 'test-key', fetcher: () => page([b, a])
  })).events.length, 1);
});

test('空、畸形、逆序的列表或单次大批变化均不可替换基准', async () => {
  const scan = (response, before) => observe(members, before, { apiKey: 'test-key', fetcher: () => response });
  const first = await scan(page([a]));
  const many = Array.from({ length: 21 }, (_, i) => 'example' + String(i + 10).padStart(4, '0'));
  assert.equal((await scan(page([...many.slice(0, 20), a]), first.state)).events.length, 20);
  await assert.rejects(scan(page([...many, a]), first.state), /20/);
  for (const response of [page([]), page(['bad', a]), Response.json({ items: [null] }),
    Response.json({ items: [
      { snippet: { position: 1, title: '乙' }, contentDetails: { videoId: b } },
      { snippet: { position: 0, title: '甲' }, contentDetails: { videoId: a } }
    ] })]) {
    await assert.rejects(scan(response, first.state), /列表/);
  }
  assert.equal((await scan(page([b, a]), first.state)).events.length, 1);
});

function reply(textDisplay, commentId = id) {
  return Response.json({ items: [{ id: commentId, snippet: { textDisplay } }] });
}

test('评论只用会员 Bearer 按编号读纯文本，初次静默，归一化后比较，改回原文仍提醒', async () => {
  let request, init;
  const scan = (text, before, task = comment) => observe(task, before, {
    apiKey: 'unused-key', accessToken: 'member-token',
    fetcher: (url, opts) => {
      request = new URL(url);
      init = opts;
      return reply(text, request.searchParams.get('id'));
    }
  });
  const first = await scan('  原来\n内容  ');
  assert.equal(request.origin + request.pathname, 'https://youtube.googleapis.com/youtube/v3/comments');
  assert.equal(request.searchParams.get('id'), id);
  assert.equal(request.searchParams.get('textFormat'), 'plainText');
  assert.equal(request.searchParams.get('part'), 'snippet');
  assert.equal(request.searchParams.has('key'), false);
  assert.equal(new Headers(init.headers).has('x-goog-api-key'), false);
  assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer member-token');
  assert.equal(init.method, 'GET');
  assert.deepEqual(first.events, []);
  const same = await scan('原来  内容', first.state);
  assert.deepEqual(same.events, []);
  const edit = await scan('新内容', same.state);
  assert.deepEqual(edit.events, [{
    title: '指定评论修改', body: '1 处改动\n• 原来 → 新\n\n修改前\n【原来】  内容\n\n修改后\n【新】内容', preview: '原来 → 新', url: comment.target
  }]);
  assert.deepEqual((await scan('新内容', edit.state)).events, []);
  assert.equal((await scan('原来 内容', edit.state)).events.length, 1);
  assert.deepEqual((await scan('其他评论', edit.state, { kind: 'comment', target: comment.target + '-2' })).events, []);
});

test('评论丢失、返回其他编号、空正文均视为失败，恢复后按原基准继续判断', async () => {
  const scan = (response, before) => observe(comment, before, { accessToken: 'test-token', fetcher: () => response });
  const first = await scan(reply('修改前'));
  for (const response of [Response.json({ items: [] }), reply('其他评论', id + '-foo'), reply('  '), reply(null)]) {
    await assert.rejects(scan(response, first.state), /评论/);
  }
  assert.equal((await scan(reply('修改后'), first.state)).events.length, 1);
});

test('缺少凭据或输入错误时不发起查询', async () => {
  let calls = 0;
  const fetcher = () => {
    calls++;
    return page([a]);
  };
  await assert.rejects(observe(comment, null, { apiKey: 'key-only', fetcher }), /授权/);
  await assert.rejects(observe(members, null, { fetcher }), /密钥/);
  await assert.rejects(observe({ kind: 'members', target: 'https://evil.test/' }, null, { apiKey: 'test-key', fetcher }));
  assert.equal(calls, 0);
});

test('保留 HTTP 错误码供刷新授权判断，不回显凭据、响应体或异常详情', async () => {
  const scan = fetcher => observe(comment, null, { accessToken: 'private-token', fetcher });
  for (const status of [400, 401, 403, 404, 429, 502]) {
    await assert.rejects(scan(() => Response.json({ error: 'private-token' }, { status })), err => {
      assert.equal(err.status, status);
      assert.doesNotMatch(err.message, /private-token/);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      return true;
    });
  }
  for (const fetcher of [() => new Response('private-token'), () => { throw new Error('private-token'); }]) {
    await assert.rejects(scan(fetcher), err => {
      assert.doesNotMatch(err.message, /private-token/);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      return true;
    });
  }
});
