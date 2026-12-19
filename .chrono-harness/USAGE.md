# ChronoAIProject/nyx-assistant-sdk 工具入口

[English](USAGE.en.md)

### SDK 官网

官网使用 GitHub Pages 的 GitHub Actions 发布源和 `github-pages` 环境。相关 PR 构建站点，`dev` 上影响站点的推送发布同一构建产物。需要手动重跑时，从 `dev` 运行 SDK website 工作流。

本机在仓库根目录使用 Node.js 22.18 或以上版本运行 `npm ci` 和 `npm run build:site`。成功时 `site/dist` 包含 `zh/index.html`、`en/index.html`、默认进入中文的根入口及共享资源，构建失败以非零状态退出。用静态服务器打开该目录，直达两种语言并检查语言切换、免登录演练的读取和更新、只读时拒绝变更，以及挂件的连接提示。公网官网的「Nyx 助手」经生产转发服务连接 NyxID，获用户授权后可在同一工单表上验收真实对话。该挂件默认加密保存子凭据，刷新后向 NyxID 核验并恢复登录。[中文官网](https://chronoaiproject.github.io/nyx-assistant-sdk/zh/) · [English](https://chronoaiproject.github.io/nyx-assistant-sdk/en/) · [发布工作流](../.github/workflows/pages.yml)

本仓在 [FILEMAP.json](FILEMAP.json) 中登记逐文件依赖和检查。业务输入、使用方和成本见[实现说明](../docs/sdk-implementation.md)。

### 工具与配置

组件的用途、开发仓库和示例见 [Chrono Harness 用户与开发者入口](https://github.com/chrono-harness/chrono-harness-main)。

开发分支为 `dev`，正式分支为 `main`。本仓选装 `cache`、`ci`、`diagnostics`、`distribution`、`harness`、`host-bootstrap`、`host-release`、`inputs`、`instructions`、`judge-ci`、`judge-cost`、`judge-filemap`、`judge-mixed`、`judge-projects`、`registration`、`judge-routes`、`judge-workflow`、`pr`、`test-git`、`worktree`、`verus`。

[组织协作规范](https://github.com/chrono-harness/chrono-harness-instructions/blob/dev/docs/contributing.md)


首次检出运行 `mise trust` 和 `mise run harness-setup`。本仓默认安装策略为 `stable`。固定配方读取 [.config/mise/conf.d/chrono-harness.toml](../.config/mise/conf.d/chrono-harness.toml)。模板答案 `tool_versions` 可以为每个工具选择 stable、preview 或精确标签。临时运行 `CHRONO_TOOL_CHANNEL=preview mise run harness-setup` 会为已选组织工具安装各自最新测试版，也可以把 `preview` 换成 `stable` 或精确的 `v` 标签。再次运行普通安装即可恢复本仓选择。CI 使用 `sh .chrono-harness/install-tools.sh`，支持相同设置。各分支、标签和 detached HEAD 使用相同规则。


安装器查询 GitHub 发行时沿用显式 CI 凭据或本机 `gh` 的 github.com 登录。可运行 `gh auth status --hostname github.com` 核对。没有凭据时，公开查询共用 GitHub 的匿名配额。请勿把令牌写入模板答案或版本文件。


刷新根指南使用 `mise run harness-setup`。`.chrono-harness/rules.json` 可用 `all` 配合 `exclude`，或 `only` 配合 `include` 逐项选择规则 ID，`off` 关闭继承。







需要查询指定 PR 时，运行 `mise exec -- chrono-pr pr-status --pr NUMBER --head-sha SHA`。有相关本地提醒时，PR 命令会在标准错误流中附上一行提示。




要切换项目语言，在干净的工作区运行以下命令选择英文或简体中文。将生成文件和答案一起提交。

```sh
uvx --from copier==9.19.1 copier update --vcs-ref :current: --answers-file .chrono-harness/template-answers.yml --skip-answered --ask language
```


## Verus 能启动，Z3 却无法运行

模板支持固定 Verus 发行包随附的 Z3 求解器。即使系统无法加载 Z3，`verus --version` 也可能成功。Linux x86_64 上，Verus `0.2026.12.06.d8ac11a` 随附的 Z3 需要 glibc 提供 `GLIBC_2.38`，libstdc++ 提供 `GLIBCXX_3.4.32`。本机和 CI 运行环境都要满足这些要求。

查看本项目失败的 Verus 操作的原始 `stderr`。如果加载器报告 Z3 缺少运行库，请换用提供这些库的兼容系统镜像。模板不支持自定义求解器路径。保留环境隔离和固定的发行包。

用相同源码重跑同一检查，确认该项证明实际执行、通过且验证了预期项目。跳过操作或验证数为零都不能证明已经恢复。



