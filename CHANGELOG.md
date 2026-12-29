# 变更记录

## v4.0.0

### 关机后也能监控

- 定时检查移到 Cloudflare Workers，状态保存在 D1。用手机或电脑打开管理页即可设置任务、查看上次检查时间和最近提醒。
- 会员专享列表上新时，评论任务可自动跟随最新视频。博主新增或修改一级评论时提醒，忽略观众留言和回复。也可用带 `lc` 的链接跟踪一条指定评论。
- 由主微信和主邮箱独立接收提醒。内容通知只发变化类型和链接，评论正文留在管理页。服务回执相互矛盾时不会误报受理，服务要求延后重试时遵从等待时间。
- Google 拒绝续期时提示重新授权，其他异常按任务连续失败三轮后提醒。可选配 [Google 外部检查](cloud/watchdog/README.md) 监测定时器停摆。配对后会同步非空的主微信密钥，外部邮箱独立配置。

### 从桌面版迁移

1. 下载并解压[云端源码包](https://github.com/fqzhou98/youtube-watch-monitor/releases/tag/v4.0.0)，按[首次部署指南](cloud/README.md#首次部署)配置自己的 Worker、D1 和 Google 授权。已有云端实例可以继续使用原管理页。
2. 重新填写监控目标和接收端。首次成功只建立基准，旧配置、历史提醒和浏览器登录状态不会自动导入。
3. 确认云端检查正常后，再停用旧版的相同任务，避免收到重复提醒。

**兼容性变化**　v4 不再提供 Windows 常驻程序、浏览器扩展、本机响铃或 SMTP 设置。云端无法识别置顶、换置顶或取消置顶。仍需这些能力时可保留 [v3.0.1](https://github.com/fqzhou98/youtube-watch-monitor/releases/tag/v3.0.1)。

## v3.0.1

- 补充 AI 开发规则、GitHub Issues 协作流程和本地 Handoff 机制。
- 整理维护文档入口、ADR 记录方式及发布验收流程。
- 新增 Bug、功能请求及 PR 模板，加入 Windows 编译、回归与打包检查。
- 本版本为维护更新，软件业务功能和使用方式保持一致。

既有版本见 [GitHub Releases](https://github.com/fqzhou98/youtube-watch-monitor/releases)。
