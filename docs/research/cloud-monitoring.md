# 云端监控的数据来源与限制

## 会员列表和评论

对同一份会员专享列表，在 [playlistItems.list](https://developers.google.com/youtube/data/reference/rest/v3/playlistItems/list) 中分别用独立 API 密钥和会员 OAuth 查询。该样本返回的视频编号和顺序一致，网页中可见的会员条目也与列表一致。条目的可见性字段不能用来判断会员专属，也无法据此判断是否能播放。监控时先核对列表与顺序，再[按视频编号去重](../../cloud/src/youtube.js)。

用 [comments.list](https://developers.google.com/youtube/data/reference/rest/v3/comments/list) 查询同一条会员评论时，仅用 API 密钥得到空列表，会员授权后能读到正文。按视频读取评论线程也需要会员授权。完成分页时可识别博主一级评论，空基准也能正常建立。结果取决于账号、视频和频道。[Google 接入说明](../../cloud/GOOGLE.md)列出本项目申请的权限与使用范围。

云端运行环境对重定向的支持与本地 Node.js 有差异。请求显式使用手动模式并拒绝跳转，通过 [workerd 模拟回归](../../cloud/test/runtime.test.js)验证。以上实测不能保证所有频道均可访问或授权长期有效。

## 会员通知与邮件备选

[YouTube 会员帮助](https://support.google.com/youtube/answer/14917424?hl=zh-Hans)说明，上传会员视频时平台会通过通知或邮件告知会员。先检查会员专属通知和邮件退订设置。帖子和直播也会产生消息，不能见信就算新视频。官方没有承诺每次都有邮件或几分钟内到达，[会员 Shorts 不触发通知](https://support.google.com/youtube/answer/7544492?hl=en)。

迁移前的桌面版检查 UUMO 会员列表和会员标识，只提醒首个已知视频之前的新增项。邮件无法还原列表顺序或发现漏信。[WebSub](https://developers.google.com/youtube/data/guides/push_notifications)列出的事件只有上传、改标题和改描述，未保证覆盖会员视频或标出会员身份。

## 评论要先分清监控目标

- **指定公开评论**可用 [comments.list](https://developers.google.com/youtube/data/reference/rest/v3/comments/list) 按编号查[纯文本正文](https://developers.google.com/youtube/v3/docs/comments)。首次只建基准，归一化空白后比较，查不到时保留基准。每 2.5 分钟一查约 576 次/日，按[每次 1 单位](https://developers.google.com/youtube/data/determine_quota_cost)计算，低于同类接口默认共享的每日 1 万单位。
- **最新会员视频的博主一级评论**由已核实从新到旧排列的 [UUMO 列表首项](https://developers.google.com/youtube/data/reference/rest/v3/playlistItems)确定视频，关闭上新提醒不影响跟随。用会员授权按视频调用 [commentThreads.list](https://developers.google.com/youtube/data/reference/rest/v3/commentThreads/list)，只取 `snippet.topLevelComment`，按[作者频道编号](https://developers.google.com/youtube/data/reference/rest/v3/comments)匹配博主。忽略观众留言和所有回复。每轮最多 5 页，每页最多 100 条。若第 5 页还有后续分页标记或读取失败，保留原基准。
- **自动跟随的提醒规则**见[云端架构决策](../adr/0001-cloud-monitor.md)。首次启用或主动换列表只在完整读取后静默建基准。同一列表后续上新时，首批博主评论也会提醒。同一视频按评论编号识别新增，按合并空白后的正文判断修改，消失不推断删除。
- **博主置顶评论**曾由桌面版识别出现、正文修改、替换和移除。当时要求连续两次成功观测均未匹配才确认移除。[评论](https://developers.google.com/youtube/v3/docs/comments)和[评论线程](https://developers.google.com/youtube/v3/docs/commentThreads)均未提供置顶字段。[相关性排序](https://developers.google.com/youtube/data/reference/rest/v3/commentThreads/list)第一条无法证明置顶。

## 两组离线验证

迁移前用模拟数据调用 v3.0.1 的 `Engine.Observe`，验证更换数据来源对提醒的影响。下表中两种任务均从评论 A 置顶开始，指定评论任务始终查询 A。每一步的提醒结果均符合预期。

| 模拟变化 | 按当前置顶判断 | 按 A 的编号判断 |
| --- | --- | --- |
| 首次读取 A | 建立基准 | 建立基准 |
| B 替换 A，A 仍在 | 提醒替换 | 无提醒 |
| 旧评论 A 被编辑，B 仍置顶 | 无提醒 | 提醒正文修改 |
| 第一次确认无置顶 | 等待复核 | 无提醒 |
| 第二次确认无置顶 | 提醒取消 | 无提醒 |
| 再次置顶 B | 提醒出现 | 无提醒 |

会员视频任务先以 A、B 建立基准。只给出 C 时，列表与历史没有交集，产生 0 条提醒。给出 C、A、B 时，产生 1 条提醒。重复同一列表后，产生 0 条提醒。因此邮件要单独按事件去重，不能把一封信当成完整列表交给原算法。

## 零月租的云端试验

按每 3 分钟读一次会员列表首页计算，每天 480 单位。若再以相同频率查一条已授权评论，合计每天 960 单位。若改为跟随最新视频，每轮读取 1 页列表和 1 至 5 页评论，每天约 960 至 2,880 单位，占[默认共享额度](https://developers.google.com/youtube/data/determine_quota_cost)的 9.6% 至 28.8%。额外列表请求、失败重试和同项目其他任务另计。实际切换前要分别核验授权、首次建基准、换视频时首批留言提醒、分页异常保留基准、提醒送达和授权失效恢复。

### 可选的邮件接入

1. 确认邮件能识别频道、会员视频类型和视频编号后，用 [Gmail 过滤器](https://support.google.com/mail/answer/10957?hl=zh-Hans)只转发匹配邮件，关闭全量转发。若账户提供 [workers.dev 收信](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#receive-email-on-workersdev)，可尝试[免自有域名](https://developers.cloudflare.com/email-service/get-started/route-emails/)接收。该功能处于测试期，默认关闭，以账户实际入口为准。[收件免费](https://developers.cloudflare.com/email-service/platform/pricing/)。先验证转发地址，保留原邮件提醒。Worker 校验来源，按频道和视频编号去重，不存整封信。若需要微信提醒，另行确认推送服务的免费额度和收件人，先只发送必要的提醒摘要。
2. 若收信入口未开放，改转至专用邮箱。因 [GmailApp](https://developers.google.com/apps-script/reference/gmail/gmail-app) 需要广泛邮箱权限，仅授权专用邮箱。Apps Script 可[每 5 分钟检查](https://developers.google.com/apps-script/reference/script/clock-trigger-builder)并[提交](https://developers.google.com/apps-script/reference/url-fetch/url-fetch-app)经签名的最少字段。个人账户[触发器总时长](https://developers.google.com/apps-script/guides/services/quotas)每天限 90 分钟。
3. [Workers 免费版](https://developers.cloudflare.com/workers/platform/limits/)每天 10 万请求，[D1](https://developers.cloudflare.com/d1/platform/pricing/)每日可读 500 万行、写 10 万行，足够两项任务按编号查询、去重和记录状态。需实测解析邮件能否满足 CPU 限额。管理页应限制本人访问，不上传浏览器凭据。

## 云浏览器的成本与限制

原扩展从脚本启动到成功上报至少需 15 秒，且读数必须稳定。按当时的规则，即使放宽至每 3 分钟一次，共用一个浏览器并行打开两页，每天也至少要 `480 × 15 ÷ 60 = 120` 分钟，未计额外加载和重试，达到 [Browser Run 标准 Chromium 免费额度](https://developers.cloudflare.com/browser-run/pricing/)每天 10 分钟的 12 倍。反过来，即使每次恰好只用 15 秒，每天也只能检查 40 轮，平均每 36 分钟一次。这是按旧版读取逻辑的估算，尚未测量云端耗时。[Kitesurf 免费测试版](https://developers.cloudflare.com/browser-run/kitesurf/)也不适合长期保留登录状态。

[YouTube 条款](https://www.youtube.com/static?template=terms)限制未经许可的自动访问，[API 开发者政策](https://developers.google.com/youtube/terms/developer-policies)也限制抓取和使用抓取得到的数据。即便取得相应许可，[Oracle 免费虚拟机](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)也可能缺容量或因闲置被回收。选 Linux 还需改造当时的 Windows 程序，并处理会话失效和重启恢复。

**若启用邮件备选**，先用模拟邮件测试重复、迟到、伪造、公开内容和失败重试，再经授权对照多次真实上新。置顶四类变化须分别验收，固定评论测试通过不能替代。
