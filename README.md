# 拾语 · 会话匣

[![Test](https://github.com/fanyue-z/dsh-session-cabinet/actions/workflows/test.yml/badge.svg)](https://github.com/fanyue-z/dsh-session-cabinet/actions/workflows/test.yml)

<img src="icon.svg" width="96" height="96" align="right" alt="拾语 · 会话匣图标">

DeepSeek Harness（DSH）社区插件「拾语 · 会话匣」（英文副名 **Shiyu · Chat Cabinet**，包名 `dsh-session-cabinet`）：在**左侧会话列表**的悬停操作条与右键菜单里提供会话管理能力——悬停快速删除、回收站、移动工作区、多格式导出、批量管理。

> 版本 0.1.8 · 适用于 DSH 0.3.0-rc.4（desktop profile）· 仅 Web 客户端。

GitHub：<https://github.com/fanyue-z/dsh-session-cabinet> · MIT

## 安装

- 从 npm 安装（把 `desktop` 换成你正在使用的 profile 名）：

  ```sh
  dsh plugin --profile desktop add dsh-session-cabinet
  ```

- 从 GitHub 安装（把 `desktop` 换成你正在使用的 profile 名）：

  ```sh
  dsh plugin --profile desktop add github:fanyue-z/dsh-session-cabinet
  ```

- 本地开发：在「设置 → 插件」通过 `plugin_manager install_bundle` 安装本目录（target 为本目录绝对路径），或按下面「本机目录与安装位置」用 `link:` 链接。

## 功能

**会话行悬停**时，行尾会出现一枚垃圾桶图标的快捷按钮（在 `⋯` / 归档 / 置顶之后）：点击即移入回收站，页面右下角的 toast 可**撤销**。

会话右键菜单新增 4 项：

| 菜单项 | 说明 |
| --- | --- |
| 移入回收站 | 单个删除，不弹确认；右下角 toast 提供**撤销**。默认保留 10 天，到期自动清理；保留期在移入时确定，之后修改设置不会重算旧条目的到期时间。 |
| 移动到工作区… | 只改会话归属与工作目录（cwd），历史/标题/归档状态保留，**不搬项目文件**。运行中的会话不能移动；已打开但未运行的会话可直接移动，重新打开后会在新工作区继续。 |
| 导出… | 在弹窗中勾选消息 → 选择格式 → 由浏览器保存到「下载」目录。PDF 与长图 PNG 需要本机检测到可用浏览器。 |
| 批量管理… | 打开批量管理弹窗，可按标题或工作区筛选、全选 / 清空选择，并批量移动或移入回收站（先检查、再确认，逐项显示结果）。 |

已归档的会话同样可以右键删除或批量删除，无需先取消归档。

### 回收站与设置

路径：**设置 → 插件 → 拾语 · 会话匣**。

- 回收站列表：标题、原工作区、删除时间、剩余天数；支持**恢复**（整组恢复：主会话 + 子代理会话 + 附件/快照）和**彻底删除**、**清空回收站**。
- **保留天数**：默认 10 天；可设 0–365 天的整数，`0` 表示**之后移入的条目**永不自动清理。新设置仅对之后移入回收站的条目生效，已有条目保留原到期时间；改为 `0` 时，此前已设置到期时间的旧条目仍会按原到期时间自动清理。到期条目在插件启动后约 3 秒起检查，并在运行期间每小时巡检清理。
- **删除范围**（底层配置能力，当前设置页未提供切换控件；界面操作默认使用推荐范围）：
  - `recommended`（默认，推荐）：会话本体 + 子代理/孙会话 + 附件副本 + 回退快照 + 派生缓存；
  - `chat-only`：只动会话本体与子代理会话，附件和快照留在磁盘；
  - `custom`：可单独开关「是否包含回退快照」（`deleteSnapshots`）。
- 删除永远不碰：工作区代码 / 文件 / Git、其他会话。被定时任务或自动化仍引用的会话会被拒绝删除并提示。

### 导出格式

| 格式 | 说明 |
| --- | --- |
| Markdown（`.md`） | 纯文本，图片以 data URI 内嵌 |
| HTML（`.html`） | 单文件网页 |
| PDF（`.pdf`） | 由本机 Edge / Chrome 无头生成，图片内嵌 |
| Word（`.docx`） | 可继续编辑（纯 JS 生成 OOXML）；图片以 `[图片：文件名]` 标记 |
| TXT（`.txt`） | 最简纯文本；图片以 `[图片：文件名]` 标记 |
| JSON（`.json`） | 结构化消息备份；图片仅记录附件引用 |
| 长图 PNG（`.png`） | 由本机 Edge / Chrome 无头渲染为一张长图，图片内嵌 |

默认只导出正文、代码与图片；「思考过程」和「工具调用与结果」默认不导出，可在导出对话框勾选。**Markdown / HTML / PDF / PNG 内嵌图片**；Word / TXT 以文件名占位；JSON 仅记录引用；其他附件在导出的正文里只列文件名。

## 本机目录与安装位置

- **源码（Git 仓库）**：本地克隆目录（示例：`D:\MyPlugins\dsh-session-cabinet`），远端 `origin` 指向 <https://github.com/fanyue-z/dsh-session-cabinet.git>（分支 `main`）。`.gitignore` 已排除依赖、日志与本地数据。
- **安装引用**：对应 profile 的 `package.json` 可以通过 `link:` 指向源目录（示例：`link:D:/MyPlugins/dsh-session-cabinet`）。改 `lib/index.js` 后在 设置 → 插件 里停用再启用即可重载；改 `lib/client.js` 后刷新页面。
- **插件数据（不是源码，不要上传 GitHub）**：默认 `%USERPROFILE%\.dsh\session-toolkit\`（`settings.json`、`trash\`、`tmp\`）。可在 host 配置里用 `dataDir` 覆盖到固定位置。**`trash\` 里是被删除会话的日志、附件副本与快照，含隐私内容，切勿提交或外传。**
- **回收站文件**：被删除的会话日志、附件副本、快照都移动进 `session-toolkit\trash\<id>\`；原工作区不再保留它们。

### 迁移源码目录

1. 在 设置 → 插件 里卸载本插件（或移除 bundle），使 profile 释放旧链接；
2. 把整个目录移动到新的固定位置；
3. 用 `plugin_manager install_bundle`（target = 新目录绝对路径）重新安装；
4. 若已初始化 Git，`.git` 会随目录一起移动。

## 命名

- 显示名：**拾语 · 会话匣**，英文副名：**Shiyu · Chat Cabinet**（`locale/zh.json`、`locale/en.json` 的 `meta.title` / `meta.description`，以及 `package.json` 的描述；设置页标题与中文显示名一致）。保留品牌「拾语」，`icon.svg` 的无障碍标题仍为「拾语 · 会话收纳与导出」。
- 包名：`dsh-session-cabinet`（npm 与 GitHub 仓库同名）。

## 限制

- 运行中的会话（正在生成、有待处理审批/工具）**不能删除、不能移动**：请先停止或切换到其他会话。已打开但未运行的空闲会话可以删除或移动；移动后可重新打开它，在新工作区继续；删除当前正在查看的空闲会话后，客户端回到新会话。
- 移动工作区要求会话未在运行、不是子代理会话；已打开但未运行可直接移动。目标工作区需已存在；带 Git worktree 关联的会话拒绝移动。
- PDF / PNG 由本机的 Microsoft Edge 或 Google Chrome 无头生成；未检测到可用浏览器时，这两种格式在导出弹窗中不可选，可改用 Markdown / HTML / Word / TXT / JSON。也可通过环境变量 `DSH_EXPORT_BROWSER` 指定浏览器可执行文件。
- 导出保存到浏览器默认下载目录，不支持自选保存路径。
- 界面与提示文案目前仅提供简体中文（`locale/en.json` 仅本地化插件名称与描述）。

## 开发与测试

- `lib/index.js`：host 半（Cordis 服务 + `/session-toolkit/api/*`，owner 鉴权）。
- `lib/client.js`：browser 半（模块加载器 id `dsh-session-cabinet`，通过 `slots.inject` 注册菜单项、`shell.overlay` 弹窗与设置页）。
- `locale/en.json`、`locale/zh.json`：插件显示名与描述。`icon.svg`（36×36 透明底矢量图标）与 `icon.png`（512×512 RGBA，市场/README 用）：暖橙渐变的归档卡片前，一枚蓝紫渐变的对话气泡带着向上箭头，寓意收好每一段对话，也随时可以带走。
- 主机逻辑测试：`test/run.mjs` 用 mock DSH 主机 + 沙箱 HOME 做集成测试，覆盖鉴权、设置校验、列表/预览、7 种导出、回收站/恢复/保留期、附件引用守卫、移动（含旧工作区归属解除与投影缓存重绑）、已打开但未运行会话的移动、跨根拒绝等。需要 Node ≥ 22.15（使用内置 zstd），运行：

  ```sh
  node test/run.mjs        # 或 npm test
  ```

  测试只操作系统临时目录（`%TEMP%\dst-test`），不会碰到真实会话数据。

## 仓库约定

- 只提交源码：`lib/`、`locale/`、`cordis.patch.yml`、`icon.svg`、`icon.png`、`package.json`、`README.md`、`LICENSE`、`.gitignore`、`test/`。
- 不要提交 `node_modules/`、`data/`、`trash/`、`settings.json` 或任何 `.dsh` 目录。
- 许可证：MIT（Copyright (c) 2026 Fanyue）。提交时使用 GitHub noreply 邮箱，不公开个人邮箱。
- 日常提交与推送：`git add -A && git commit -m "..." && git push`。
