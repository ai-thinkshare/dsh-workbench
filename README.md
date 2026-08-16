# dsh-workbench

DSH Cordis 插件 —— 侧栏工作台：工作区浏览器（会话/文件 + 目录树/变更文件 + 会话置顶 + 运行状态点）+ 右侧多标签文件预览 + composer 文件引用 chip + 输入历史 ↑/↓ 召回。

输入历史：composer 文本框终端式 ↑/↓ 召回——草稿为空时 ↑ 填入最近一条已发消息，导航中 ↑/↓ 前后翻，↓ 越过最新一条恢复原草稿，任意其他键退出导航（保留当前文本）。数据源是会话视图投影的 `chat.nodes`（`kind` 为 `user`/`steering` 的节点取 `data.content` 文本块，新→旧、连续去重、上限 100），与聊天渲染同源，含历史窗口回放；按会话隔离，切会话自动重置。安全边界：IME 组态（`isComposing`/keyCode 229）永不劫持；非空草稿上 ↑ 不劫持（光标照常移动）；有文件 chip 时不进入召回（`setDraft` 是纯字符串替换，会丢 occurrence 元数据）。

会话置顶：会话行 ··· 菜单首项「置顶 / 取消置顶」，置顶会话浮到列表顶部（组内仍按时间倒序）；**图钉徽标在行尾**（标题后、时间前，accent 色小图标），行首槽位留给实时状态点——置顶与运行中/等待/选中互不遮挡、可共存；状态存 `localStorage['workbench-pinned']`（JSON 数组），跨刷新、跨 dsh 重启保留（会话 API 只有 rename、无元数据接口，故走客户端存储）。

运行状态点：会话行首标记按原生 sessionStatuses 的优先级渲染——等待审批/回答（warn 色实心点，读 `s.pendingInteraction`）> 运行中（复刻原生 StateDot ongoing：10px 视口 8 个 2px 像素环，keyframes 逐字拷贝自原生 `_dsh-state-dot-chase` 阶梯追逐 1→.6→.35→.15，(i-8)×125ms 负延迟错峰，读 `s.running`，列表快照 mutation 驱动实时跳动）> 选中蓝点 > 灰点。置顶不参与该阶梯（独立行尾徽标）。

CSS 注入幂等策略：`<style data-workbench-css>` 标签**存在则同步 textContent、不存在则创建**——不能只做"存在即跳过"，否则模块热重载（HMR，页面不刷新）时旧标签缺新 keyframes，动画静默失效（wb-dot-run 上线首日就踩过：追逐动画在用户浏览器里一个像素不动）。

本插件是**持久 profile 插件**：源码直接随 profile 加载，不经过动态插件的 define/run 流程。改 `lib/client.js`（Client 半）后浏览器刷新页面即可生效；改 `index.js`（Host 半）需重启 `dsh web`。

## 结构

```
index.js        Host 半：注册 POST /workbench/rpc 路由（{method, args} 分发到 6 个 wb/* 处理器）
lib/client.js   Client 半：__ModuleLoader__ 格式，slot 注册 sidebar.workspaces /
                conversation.input.dock / shell.overlay + @ 文件引用源
```

## 变更文件 = 原生"产物"镜像（不再走 Host RPC）

文件页的"变更文件"标签页显示的就是**原生会话视图里的产物（deliverables）**，同源同规则：

- 数据源：dock 槽位（`conversation.input.dock`，session 作用域）标准 kit 里的 `useSession` →
  `snap.chat.timeline` → 每个 turn 的 `deliverables` Location data
  （由 `@deepseek-ai/dsh-client-ui-deliverables` 的会话事件累加器发布——diff/edit 卡片 + **成功的** `tool/result` 才计入，读/删除/失败一律不算）。
- 聚合：`deliverablesFromTimeline()` 遍历全部 turn，按路径去重取最新 seq，新→旧排序，上限 200。
- 响应式：timeline 变化（新产物 / 历史窗口装载 / 切会话）自动刷新，无轮询、无 changed-files RPC
  （该 Host 处理器已删除；历史窗口重放同样经过累加器，所以重开旧会话也能看到当年的产物）。

## 临时禁用（对照原生效果）

三种开关，**无需重启 dsh / 无需改 patch**，浏览器刷新即生效：

| 开关 | 操作 | 场景 |
|---|---|---|
| URL 参数 | 访问 `http://127.0.0.1:3080/?workbench=off` | 一次性对比（下次正常打开自动恢复） |
| localStorage | console 执行 `localStorage.setItem('workbench-disabled','1')` 后刷新 | 持续禁用，跨刷新保留 |
| 恢复 | `localStorage.removeItem('workbench-disabled')` 后刷新 | 回到插件效果 |

原理：`apply()` 在**任何副作用之前**（CSS 标签、slot 注册、监听器）检测开关，命中即 return——UI、chip 样式、`@文件`源整体消失，恢复原生侧栏。禁用时会在 localStorage 留 `workbench-was-disabled=1` 标记（可用来在页面别处提示当前处于禁用态）。

彻底卸载（长期不用）仍走 `cordis.patch.yml` 注释 + 重启。

## 开发循环

1. 改 `lib/client.js`（UI）→ 浏览器刷新页面即可（模块随页面加载）
2. 改 `index.js`（Host 路由）→ 重启 `dsh web`
3. 接线（已接）：`~/.dsh/profiles/web/package.json` 的 `link:` 依赖 + `cordis.patch.yml` 的 insert 条目

**坑位备忘**：

- 客户端计时**只能**用文件内自带的 `later()/every()` 助手——`ctx.timeout/ctx.interval` 是动态沙箱的注入能力，持久插件直接调用会抛 TypeError，症状是 UI 永远停在"加载中"而网络请求全 200。
- `callHost` 走 `fetch POST /workbench/rpc`；新增 RPC 方法在 `index.js` 的 `handlers` 表加条目即可，两端协议 `{method, args} → JSON 值`。
- 改完 client 别忘了 console 检查（应 0 错误）；挂载标记 = 侧栏底部状态行 + `style[data-workbench-css]` 唯一。

## 调试

- Host 路由冒烟测试（任意本机绝对路径均可）：
  `curl -s -X POST http://127.0.0.1:3080/workbench/rpc -H 'content-type: application/json' -d '{"method":"wb/list-dir","args":{"path":"/absolute/path/to/some/dir"}}'`
- 浏览器 console 应 0 错误；侧栏底部有 "chip 自适应宽度 · 光标视觉对齐" 状态行即插件已加载。

## License

MIT
