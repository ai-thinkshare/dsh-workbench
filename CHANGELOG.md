# Changelog

本项目的所有显著变更都记录在此文件中。
格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-08-16

首个公开版本。侧栏工作台：工作区浏览器 + 多标签文件预览 + composer 文件引用 chip。

### 新增

- **工作区浏览器侧栏**（`sidebar.workspaces` 槽位）
  - 工作区下拉切换器，带「工作区」栏目标题与 tooltip
  - 会话列表：置顶、重命名、分叉、归档、多选菜单
  - 文件页：目录树浏览 + 变更文件（镜像原生会话"产物"投影）
  - 字号体系对齐原生侧栏（标题 14px/20px、meta 12px）
- **会话置顶**：··· 菜单「置顶 / 取消置顶」，置顶浮顶（组内时间倒序），
  行尾图钉徽标；状态存 `localStorage['workbench-pinned']`，跨刷新/重启保留
- **运行状态点**：行首按原生 sessionStatuses 优先级渲染——等待审批/回答
  （warn 实心点）> 运行中（复刻原生 StateDot 追逐动画）> 选中 > 空闲；
  与置顶徽标可共存
- **多标签文件预览**（`shell.overlay`）：md/html/代码/图片，拖拽调宽、
  选中行引用到对话、超大文件渲染上限与超时降级
- **composer 文件 chip 增强**：自适应宽度、悬停 × 删除、自绘光标对齐
- **`@` 文件引用源**：输入 `@` 检索目录树内文件
- **输入历史 ↑/↓ 召回**：终端式历史导航，与聊天投影同源（含历史窗口
  回放），IME 组态 / 非空草稿 / 含 chip 草稿三重安全边界
- **Host RPC 路由** `POST /workbench/rpc`：列表工作区/会话、目录、读文件、
  图片内联（512KB 文本上限、8MB 资产上限）
- **RPC 路径白名单（安全加固）**：`wb/list-dir` / `wb/read-file` /
  `wb/file-url` / `wb/read-asset` 仅允许读取已注册工作区与任一会话 cwd
  下的路径；词法归一化防目录穿越；根列表 3s TTL 动态刷新；
  `DSH_WORKBENCH_UNRESTRICTED=1` 可恢复不受限读取；纯函数带单元测试
  （`npm test`）
- **临时禁用开关**：URL `?workbench=off` 一次性对比 / localStorage
  `workbench-disabled=1` 持续禁用，无需重启

### 已知限制

- 置顶状态存于浏览器 localStorage（会话 API 暂无元数据接口），换浏览器不同步
- 路径白名单内的符号链接仍可指向范围外文件（创建链接需本机写权限，详见 README 安全说明）
- 变更文件面板依赖原生 deliverables 投影，历史窗口未装载的早期 turn 不计入

[0.1.0]: https://github.com/ai-thinkshare/dsh-workbench/releases/tag/v0.1.0
