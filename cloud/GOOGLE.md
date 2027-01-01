# 让云端助手读取自己的会员列表和评论

**如果只有你自己用，建议用购买该频道会员的 Google 账号创建个人项目，先只配一次 OAuth 授权。** 两项任务都可以用这份授权。另配 API 密钥后，会员列表优先用密钥查询，评论仍用会员授权。只想试上新提醒时，也可以只配密钥。

Google APIs Explorer 的授权只供当时的接口试验使用。无需复制它的凭据、Cookie 或令牌。不要把 Google 账号密码填进管理页，也不要把密钥、授权地址、回调地址里的临时参数或凭据文件发到聊天或提交到 Git。

## 1. 从自己的管理页复制回调地址

部署好助手后，用管理口令登录自己的 HTTPS 网页，打开 **Google 接入 → 配置**。在「会员评论」下点「复制」。重定向 URI 的格式如下，实际使用时请粘贴页面给出的完整地址。

```text
https://<你的助手域名>/api/oauth/callback
```

这个地址用于授权后返回助手。填在 Google 的「已获授权的重定向 URI」中，「已获授权的 JavaScript 来源」可留空。域名、路径、大小写和末尾斜杠都要[完全匹配](https://developers.google.com/identity/protocols/oauth2/web-server)。换电脑但保留原云端域名时，无需改地址。

## 2. 创建一个独立的 Google Cloud 项目

以下两条路线任选其一。只使用 YouTube Data API v3 的默认配额，不开通其他付费服务。若看到要求绑定结算账号或升级的页面，先核对所选产品和项目。

### 路线 A · 个人专用，推荐

1. 确认当前登录的是开通频道会员的 Google 账号。打开 [Google 个人模式设置页](https://console.cloud.google.com/auth/overview/personal)，选择新建项目。首次使用时，继续操作会创建一个独立项目。
2. 应用类型选 **Web application（Web 应用）**，填入第 1 步的重定向 URI。核对条款后由你本人确认并继续。
3. 创建完成时，把「客户端 ID」和「客户端密钥」分别保存到密码管理器。关闭弹窗后，完整密钥可能无法再次查看。
4. 在控制台顶部确认选中刚创建的项目，打开 [YouTube Data API v3](https://console.cloud.google.com/apis/library/youtube.googleapis.com)，点「启用」。若显示「管理」，表示已启用。

[Google 个人模式](https://support.google.com/cloud/answer/15544987)仅允许创建应用的账号授权，免应用验证，不受外部测试用户 7 天期限影响。**个人模式与外部模式无法相互切换。** 如果将来要让其他 Google 账号也能授权，需要新建项目。若入口不可用，改走路线 B。

### 路线 B · 外部应用，先用自己的测试账号

1. [新建 Google Cloud 项目](https://console.cloud.google.com/projectcreate)，给它取一个容易识别的名字。选中该项目，按[官方接入说明](https://developers.google.com/youtube/data/getting-started)启用 [YouTube Data API v3](https://console.cloud.google.com/apis/library/youtube.googleapis.com)。只试 API 密钥时可以直接跳到第 4 节。
2. 在 [Google Auth Platform](https://console.cloud.google.com/auth/overview) 点「开始使用」，填写应用名称和自己的支持邮箱，受众选 **External（外部）**，填写联系邮箱，阅读并确认条款后创建。已配置过的项目可直接进入受众设置。
3. 在[受众](https://console.cloud.google.com/auth/audience)保留 **Testing（测试）**。在「测试用户」里添加购买该频道会员的账号邮箱并保存。在[数据访问权限](https://console.cloud.google.com/auth/scopes)添加 `https://www.googleapis.com/auth/youtube.force-ssl` 这一个范围。详见[授权页面设置](https://developers.google.com/workspace/guides/configure-oauth-consent)。
4. 打开[客户端](https://console.cloud.google.com/auth/clients)，点「创建客户端」，选择 **Web 应用**，填写名称，添加第 1 步的重定向 URI。创建后立即将两个客户端凭据保存到密码管理器。

本助手申请 YouTube 权限，[外部测试模式的授权和刷新令牌会在 7 天后失效](https://support.google.com/cloud/answer/15549945)。届时需要回管理页重新授权。若考虑切换到 **In production（正式发布）**，先确认受众扩大和 Google 的验证要求。正式发布后建议重新授权。任何模式下，主动撤权、长时间不用等情况都可能导致[刷新令牌失效](https://developers.google.com/identity/protocols/oauth2#expiration)。

## 3. 用会员账号授权

1. 返回管理页 **Google 接入 → 配置**，分别粘贴「客户端 ID」和「客户端密钥」，点「保存设置」，再点「授权会员账号」。
2. 确认进入 Google 的账号页面，核对应用、账号和权限。**Google 的 [`youtube.force-ssl` 权限](https://developers.google.com/identity/protocols/oauth2/scopes#youtube)还允许编辑和永久删除视频、评分、评论及字幕。** 当前助手对 YouTube 数据只发起读取请求。授权意味着云端持有可离线更新的令牌，接受这一权限范围后再同意。若不接受，可只用下一节的密钥监控会员列表。
3. 返回管理页后确认「会员账号授权」显示「已授权」。更换 OAuth 客户端时，先点「断开授权」，保存新凭据后再授权。若出现 `redirect_uri_mismatch`，对照第 1 步逐字检查。若出现 `client_user_mismatch`，请改用创建个人应用的账号。

## 4. 可选，给会员列表单独配置 API 密钥

在同一项目的[凭据](https://console.cloud.google.com/apis/credentials)里点「创建凭据 → API 密钥」。将「API 限制」设为「限制密钥」，**仅勾选 YouTube Data API v3** 并保存。在助手的「Google 接入」中填入「YouTube API 密钥」后保存。

调用来自 Cloudflare Worker。请勿把应用限制设为浏览器网站来源或自己电脑的 IP，详情见 [Google 的密钥限制说明](https://docs.cloud.google.com/api-keys/docs/add-restrictions-api-keys)。密钥无效时，修正它或勾选「清除已保存的值」并保存，列表任务才会改用已有会员授权。

## 5. 检查监控目标和首次读取

若目标已经填好，先打开对应链接确认内容。需要更改时，在「监控任务」里点「设置目标」。

| 监控任务 | 从哪里复制链接 |
| --- | --- |
| 会员专属新视频 | 在电脑上登录 YouTube，进入博主的会员专区，打开会员专享播放列表或「查看全部」。确认网址中有 `list=UUMO…`，视频按新到旧排列。粘贴完整地址或这个列表编号。请勿从普通频道编号猜测列表编号。 |
| 评论 · 跟随最新会员视频 | 先在「会员专属新视频」里保存上面的列表。评论任务选择「跟随最新会员视频」，无需逐期复制评论链接。关闭新视频提醒仍可跟随。 |
| 评论 · 指定评论链接 | 只想跟踪一条评论时，点击该条评论旁的[发布时间](https://support.google.com/youtube/answer/6000976)，复制含 `v=…&lc=…` 的完整地址。单独的视频链接无法定位评论。 |

启用任务，保存后点「立即检查」。初次读取只建基准。自动跟随在保存时会先读取数据，成功后请核对「当前视频」和「博主一级评论」条数。首次启用或更换列表时不会补发历史提醒。同一列表上新后，首个视频上的首批博主一级评论也会提醒。若只想核对读取效果，验证期间可先关闭推送渠道。

[会员列表](https://developers.google.com/youtube/data/reference/rest/v3/playlistItems/list)和[会员评论线程](https://developers.google.com/youtube/data/reference/rest/v3/commentThreads/list)能否读取取决于实际频道和账号。自动跟随只关注博主本人的一级评论。指定评论模式按原链接跟踪。已记录的评论连续两次确认不可见后会提醒一次，无法判断是否删除或取消置顶。读取失败时保留原基准，先检查会员资格、账号、链接和配额。

发现会员视频上新时，额外使用一次 [videos.list](https://developers.google.com/youtube/data/reference/rest/v3/videos/list) 批量查询简体中文标题，未提供时使用原题。

## 配额、换电脑与停用

- **配额**　每 3 分钟一轮，每轮读取 1 页列表和 1 至 5 页评论，每天约 960 至 2,880 单位。额外列表请求、重试和手动检查另计。[默认共享配额](https://developers.google.com/youtube/data/determine_quota_cost)为每天 10,000 单位，按太平洋时间午夜重置。在[配额控制台](https://console.cloud.google.com/apis/api/youtube.googleapis.com/quotas)查看实际用量。
- **换电脑**　保留管理页地址、Google 项目名称和客户端名称。管理口令、密钥等单独放在密码管理器。沿用原 Worker 和数据库时，直接在新电脑登录管理页。推送服务会收到会员视频标题或评论正文，包括修改前后的内容。请仅启用本人控制的收件渠道。
- **停用**　先关闭两个任务，点「Google 接入 → 配置 → 断开授权」，再到 [Google 账号的关联应用](https://myaccount.google.com/connections)检查并[移除该应用的访问权限](https://support.google.com/accounts/answer/13533235)。另配的 API 密钥独立生效，停用时还需清除管理页保存的密钥，并在 Google Cloud 中删除不再使用的专用密钥。撤权不会自动删除以前收到的消息。
