# YouTube 监控助手 v4.0.0

Cloudflare 定时检查 YouTube，发现变化后通知主微信和主邮箱。管理页可以在手机或电脑上打开。关闭网页、退出浏览器或关机后，监控仍会继续。

## 更新公告

v4.0.0 改为个人自部署的云端版。会员列表上新后，评论任务可以自动跟随最新视频。首次读取只记录已有内容，后续发现博主新增或修改一级评论时再提醒。还可单独配置外部检查，在定时器停止运行时收到告警。

**从 v3 升级**需要在自己的 Cloudflare 账号里部署并重新授权。桌面版的任务、历史记录和登录状态不会自动迁移。云端版无法判断评论是否置顶。需要这项功能的用户仍可下载 [v3.0.1 桌面版](https://github.com/fqzhou98/youtube-watch-monitor/releases/tag/v3.0.1)。

[下载 v4.0.0 源码包](https://github.com/fqzhou98/youtube-watch-monitor/releases/download/v4.0.0/youtube-watch-monitor-4.0.0.zip) · [首次部署](cloud/README.md#首次部署) · [完整更新说明](CHANGELOG.md#v400)

## 监控内容

- **会员专属新视频**　从按新到旧排列的会员专享列表识别新视频。首次成功只建立基准，后续补入的历史视频不会触发提醒。
- **跟随最新视频**　只检查列表首个视频下博主本人的一级评论，提醒新增和正文修改。忽略观众留言和回复。
- **指定评论**　按带 `lc` 的链接跟踪一条评论，正文修改时提醒。两种评论模式都无法识别置顶变化。

## 使用和维护

已有部署的管理页地址保存在原部署目录的 `cloud/private/url.txt`。换电脑后可以使用原网址和密码登录。请单独保管恢复口令与数据加密密钥。

- [日常使用、提醒设置、恢复与换机](cloud/README.md)
- [Google 授权与目标链接](cloud/GOOGLE.md)
- [独立检查云端定时器](cloud/watchdog/README.md)
- [系统维护指南](docs/maintenance.md) · [术语表](GLOSSARY.md) · [架构决策](docs/adr/README.md) · [变更记录](CHANGELOG.md)

## 开发验证

使用 Node.js 24 和 npm，在仓库根目录执行以下命令。

```sh
cd cloud
npm ci
npm test
npm run preview
```

测试使用模拟数据。预演只构建 Worker，不更新线上服务。部署标识、私有配置和换机包请勿提交。

本项目采用 [MIT 许可](LICENSE)。
