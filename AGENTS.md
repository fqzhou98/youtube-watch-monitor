# 项目协作指南

- 开始前检查 Git 分支、提交和工作区，阅读对应 Issue、评论、验收标准及依赖。复用 [README](README.md) 的构建流程、[系统维护指南](docs/maintenance.md) 和 `.editorconfig`。
- 保持软件稳定和操作习惯，限制修改范围。业务规则先查代码、[术语表](GLOSSARY.md)和 [ADR](docs/adr/README.md)，仍不明确时向维护者确认。大规模重构、破坏性操作、权限调整和正式发布需确认。
- 实施前明确验收，修复前尽量复现，核心规则优先补回归。保留有效测试。报告实际结果、影响、风险和未验证项。测试使用模拟数据，真实环境或硬件验证单独记录。
- 默认分支保存稳定代码。重要改动走独立分支和 PR，适用时在分支名带 Issue 编号。提交说明目的，单独暂存相关文件，保留用户改动。审查需求、兼容性、回归、异常、资源、安全和测试，按严重程度报告。CI 通过并获授权后合并。

## 版本更新

- 每次正式发布（含补丁版）经维护者确认后，按[发布与验收清单](docs/maintenance.md#每次正式发布的验收清单)同步更新 **GitHub、官网和维护者的个人云端监控**。GitHub 和官网同步更新公告与下载，个人实例按同一版本原地升级。
- 升级前核对恢复点，保留现有配置、密钥、授权、监控基准、历史记录和投递状态。只保留现有个人域名入口，禁止重开旧入口或在官网、公开仓库及发行包中披露后台地址和私有信息。
- 分别核验三处版本、下载和云端运行情况。任一处失败或未验证，明确记录未完成项、影响和后续处理，全部通过后才能报告发布完成。

## Agent skills

### Issue tracker

需求、规格、Bug、技术债务及进度使用 [GitHub Issues 工作流](docs/agents/issue-tracker.md)。提交新任务前查重，复杂需求先定规格，完成后记录验证并在验收后关闭。敏感数据留在受控环境。

### Triage labels

使用[五个官方默认分类标签](docs/agents/triage-labels.md)。

### Domain docs

使用[单一业务域配置](docs/agents/domain.md)，设计原因和约束集中记录在 ADR。

### 选择技能

按任务选择已安装版本，并遵循显式调用要求。选型可用 `ask-matt`，项目配置用 `setup-matt-pocock-skills`。复杂需求用 `grill-with-docs` 或 `grill-me`，再用 `to-spec`、`to-tickets`。Issue 分类用 `triage`，实现用 `implement` 或 `implement-spec`，Bug 用 `diagnosing-bugs`，核心回归用 `tdd`，架构检查用 `improve-codebase-architecture`，交付用 `code-review` 和 `pr`。日常流程见[维护指南](docs/maintenance.md#日常开发与发布)。

## 跨会话交接

- **继续旧任务**：阅读本文件及相关文档，检查分支、HEAD 和工作区。如果 `docs/maintenance/HANDOFF.md` 存在，读取并核对任务、提交、代码及关联 Issue/PR，再确定已完成、待办和未验证事项。独立新任务按自身上下文启动。
- **暂停、结束、下次继续或切换会话/模型**：按 `handoff` 的调用规则生成临时交接，并更新本地 `docs/maintenance/HANDOFF.md`。模板字段见[维护指南](docs/maintenance.md#handoff-记录)。合并旧记录里仍有效的未完成事项，过滤敏感信息。
- **跨设备和复盘**：在授权范围内把脱敏进度写到关联 Issue。生成交接本身不触发提交、推送、关 Issue 或合并。重要开发或发布后可用 `retro`，将长期有效的结论写入对应文档。
