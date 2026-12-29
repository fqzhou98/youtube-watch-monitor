const youtube = 'https://www.youtube.com';
const playlistId = /^UUMO[\w-]{20,40}$/;
const videoId = /^[\w-]{11}$/;
const commentId = /^[\w.-]{10,200}$/;

export function normalizeTarget(kind, value) {
  if (kind !== 'members' && kind !== 'comment') throw new Error('不支持此监控类型');
  const invalid = new Error(kind === 'members'
    ? '请填写 UUMO 开头的会员专享列表编号或链接'
    : '请复制评论发布时间的链接，需包含视频编号和 lc 评论编号');
  if (typeof value !== 'string' || value.length > 4096) throw invalid;
  const input = value.trim();
  if (kind === 'members' && playlistId.test(input)) return youtube + '/playlist?list=' + input;
  let url;
  try {
    url = new URL(input);
  } catch {
    throw invalid;
  }
  const short = url.hostname === 'youtu.be';
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
    (!short && !['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname))) throw invalid;
  const param = key => url.searchParams.getAll(key).length === 1 ? url.searchParams.get(key) : '';
  if (kind === 'members') {
    const list = param('list');
    if (short || !['/playlist', '/watch'].includes(url.pathname) || !playlistId.test(list)) throw invalid;
    return youtube + '/playlist?list=' + list;
  }
  const video = short ? url.pathname.slice(1) : url.pathname === '/watch' ? param('v')
    : url.pathname.match(/^\/(?:shorts|live)\/([\w-]+)$/)?.[1] || '';
  const lc = param('lc');
  if (!videoId.test(video) || !commentId.test(lc)) throw invalid;
  return youtube + '/watch?v=' + video + '&lc=' + lc;
}

async function read(resource, params, headers, fetcher) {
  const url = new URL('https://youtube.googleapis.com/youtube/v3/' + resource);
  url.search = new URLSearchParams(params).toString();
  let response;
  try {
    response = await fetcher(url.href, {
      method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(10000)
    });
    if (response.ok) return await response.json();
  } catch {
    throw new Error('YouTube 请求超时或未返回有效数据，请稍后重试');
  }
  const status = response.status;
  const reason = {
    400: '请核对 API 密钥和监控目标',
    401: 'Google 授权无效，请重新授权',
    403: '请检查 YouTube API 是否启用、权限和剩余配额',
    404: '未找到目标，请核对链接和访问权限',
    429: '请求受限，请稍后重试'
  }[status] || '服务暂不可用，请稍后重试';
  throw Object.assign(new Error('YouTube ' + status + '，' + reason), { status });
}

async function readMembers(target, previous, headers, fetcher) {
  const params = {
    part: 'snippet,contentDetails', playlistId: new URL(target).searchParams.get('list'), maxResults: '50',
    fields: 'nextPageToken,items(snippet(position,title,videoOwnerChannelId),contentDetails(videoId))'
  };
  const known = new Set(previous?.seen);
  const videos = new Set();
  const events = [];
  let position = -1;
  let latest;
  let anchored = !previous;
  // 列表按新到旧排序。首次只存首页，历史补录不提醒。
  for (let page = 0; page < 3; page++) {
    const data = await read('playlistItems', params, headers, fetcher);
    if (!Array.isArray(data?.items) || !data.items.length) throw new Error('未读到会员视频，请核对列表和访问权限');
    for (const item of data.items) {
      const id = item?.contentDetails?.videoId;
      const { title, position: index } = item?.snippet ?? {};
      if (typeof id !== 'string' || !videoId.test(id) || typeof title !== 'string' || !title.trim() ||
          title.length > 1000 || !Number.isInteger(index) || index <= position) {
        throw new Error('会员列表数据或排序异常，本次不更改基准');
      }
      position = index;
      if (index === 0) latest = {videoId:id,ownerId:item.snippet.videoOwnerChannelId};
      if (videos.has(id)) continue;
      videos.add(id);
      if (known.has(id)) anchored = true;
      if (!anchored) {
        events.push({ title: '发现新的会员专属视频', body: title, url: youtube + '/watch?v=' + id });
      }
    }
    if (anchored || !data.nextPageToken) break;
    params.pageToken = data.nextPageToken;
  }
  if (!anchored) throw new Error('会员列表与历史无交集，暂不判断上新，请核对列表或重建基准');
  if (events.length > 20) throw new Error('一次新增超过 20 个视频，请核对列表并手动重建基准');
  const seen = [...new Set([...videos, ...known])].slice(0, 1000);
  // 仅本轮实际返回的编号可确认为密钥可读。历史交集仍用完整基准判断。
  const keyed = new Set(previous?.keySeen);
  if (headers['x-goog-api-key']) for (const id of videos) keyed.add(id);
  const keySeen = seen.filter(id => keyed.has(id));
  const summary = !previous ? '已建立 ' + seen.length + ' 个会员视频基准'
    : events.length ? '发现 ' + events.length + ' 个新的会员视频' : '会员列表正常，未发现新视频';
  return { state: { target, seen, keySeen }, events, summary, latest };
}

// The playlist head identifies the video. Only channel IDs identify its owner.
// Neither a high ranking nor a matching display name is evidence of a pin.
async function readAuthor(target, latest, previous, headers, fetcher) {
  const video = latest?.videoId;
  if (!videoId.test(video || '')) throw new Error('无法确认会员列表首个视频，保留上次基准');
  const params = {
    part:'snippet', videoId:video, order:'time', textFormat:'plainText', maxResults:'100',
    fields:'nextPageToken,items(snippet(channelId,videoId,topLevelComment(id,snippet(authorChannelId,textDisplay))))'
  };
  const current = new Map();
  const scanned = new Set();
  let identified = false;
  const channel = /^UC[\w-]{22}$/;
  let owner = latest.ownerId;
  for (let page = 0; page < 5; page++) {
    const data = await read('commentThreads', params, headers, fetcher);
    if (!Array.isArray(data?.items)) throw new Error('评论列表读取不完整，保留上次基准');
    for (const thread of data.items) {
      const row = thread?.snippet;
      const top = row?.topLevelComment;
      if (row?.videoId !== video || !top?.snippet || !commentId.test(top.id || '') ||
          (row.channelId && owner && row.channelId !== owner)) {
        throw new Error('评论与视频信息不匹配，保留上次基准');
      }
      owner ||= row.channelId;
      if (!channel.test(owner || '')) throw new Error('无法确认视频所属频道，保留上次基准');
      scanned.add(top.id);
      const author = top.snippet.authorChannelId?.value;
      if (channel.test(author || '')) identified = true;
      if (author !== owner) continue;
      const raw = top.snippet.textDisplay;
      if (typeof raw !== 'string' || !raw.trim() || raw.length > 15000) {
        throw new Error('博主评论数据不完整，保留上次基准');
      }
      current.set(top.id, raw.replace(/\s+/g,' ').trim());
    }
    if (!data.nextPageToken) break;
    if (page === 4) throw new Error('一级评论超过 500 条，保留上次基准。可改用指定评论链接。');
    params.pageToken = data.nextPageToken;
  }
  if (scanned.size && !identified) throw new Error('未读到评论作者频道编号，保留上次基准');
  const same = previous?.videoId === video;
  if (same && owner && previous.owner && previous.owner !== owner) throw new Error('视频所属频道不匹配');
  const now = Date.now();
  const old = same ? [...previous.comments, ...previous.missing] : [];
  const known = new Map(old.map(item => [item.id,item.text]));
  const missing = old.filter(item => !current.has(item.id) && now - item.at < 28 * 86400000);
  const comments = Array.from(current, ([id,text]) => ({id,text,at:now}));
  const recent = [...new Set([video,...(previous?.recent || [])])].slice(0,50);
  const state = {target,videoId:video,owner,comments,missing,recent};
  if (JSON.stringify(state).length > 160000) throw new Error('博主评论过长，保留上次基准。可改用指定评论链接。');
  const events = [];
  let added = 0;
  if (same || (previous && !previous.recent.includes(video))) {
    for (const {id,text} of comments) {
      const before = known.get(id);
      if (before === text) continue;
      if (!before) added++;
      events.push({
        title: before ? '博主一级评论已修改' : '博主新增一级评论',
        body: before ? '变化前\n' + before + '\n\n变化后\n' + text : text,
        url: youtube + '/watch?v=' + video + '&lc=' + id
      });
    }
  }
  if (events.length > 20) throw new Error('本轮博主评论变化超过 20 条，请核对目标');
  const summary = !comments.length ? '正在等待博主发布一级评论。'
    : events.length ? '博主评论新增 ' + added + ' 条，修改 ' + (events.length-added) + ' 条。'
    : same ? '博主一级评论未变。' : '已建立博主一级评论基准。';
  return {state,events,summary:'已检查 ' + scanned.size + ' 条一级评论。' + summary};
}

// comments.list 按编号读不到置顶状态。读不到目标也无法证明它已被取消置顶。
async function readComment(target, previous, headers, fetcher) {
  const id = new URL(target).searchParams.get('lc');
  const data = await read('comments', {
    part: 'snippet', id, textFormat: 'plainText', fields: 'items(id,snippet(textDisplay))'
  }, headers, fetcher);
  const item = data?.items?.[0];
  const raw = item?.snippet?.textDisplay;
  if (item?.id !== id || typeof raw !== 'string' || !raw.trim() || raw.length > 15000) {
    throw new Error('未读到指定评论正文，请核对评论链接、会员资格和 Google 授权');
  }
  const text = raw.replace(/\s+/g, ' ').trim();
  const events = [];
  if (previous && previous.text !== text) {
    events.push({
      title: '评论正文已修改',
      body: '变化前\n' + previous.text + '\n\n变化后\n' + text,
      url: target
    });
  }
  const summary = !previous ? '指定评论已建立基准' : events.length ? '评论正文已修改' : '评论正文未变';
  return { state: { target, text }, events, summary };
}

export async function observe(task, previous, { apiKey, accessToken, fetcher = fetch }) {
  const auto = task.kind === 'comment' && task.mode === 'latest';
  const target = normalizeTarget(auto ? 'members' : task.kind, task.target);
  if (previous?.target !== target) previous = null;
  if (task.kind === 'comment') {
    if (!accessToken) throw new Error('请先使用会员账号完成 Google 授权');
    if (auto) return readAuthor(target, task.latest, previous, {Authorization:'Bearer ' + accessToken}, fetcher);
    return readComment(target, previous, { Authorization: 'Bearer ' + accessToken }, fetcher);
  }
  if (!apiKey && !accessToken) throw new Error('请先配置 YouTube API 密钥或完成 Google 授权');
  const headers = apiKey ? { 'x-goog-api-key': apiKey } : { Authorization: 'Bearer ' + accessToken };
  return readMembers(target, previous, headers, fetcher);
}
