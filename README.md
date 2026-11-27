<p align="center"><img src="icon.svg" width="72" height="72" alt=""></p>

<h1 align="center">magpie-hark-web</h1>

<p align="center">
  把 <a href="https://hark.com">hark.com</a> 的网页账号接进 <a href="https://github.com/yetone/magpie">Magpie</a>：<br>
  在浏览器里登录或复用日常 Chrome 会话，通过 OpenAI 兼容接口进行问答与代码生成，<br>
  并在额度卡片上查看每日 Token 与周期额度池用量。
</p>

<p align="center">
  Provider id：<code>hark-web</code> · 模型：<code>hark-web/hark</code>、<code>hark-web/hark-chat</code> · macOS / Windows / Linux · MIT
</p>

> [!WARNING]
> **纯聊天转发：不提供本地 Agent 工具执行能力**
>
> - **✅ 可正常使用**：纯问答、代码生成、常规 OpenAI Chat Completions 对话（如 Python/JS SDK 调用、普通对话窗口、总结翻译等）。
> - **仅转发最新用户消息**：每次只发送最后一条 `role=user` 消息的完整正文（多行、多句原样保留），不发送此前的用户消息、任何助手回复、system/developer 指令或工具数据；`tools`、`tool_choice` 等字段会被安全忽略。
> - **附件也只含当前消息**：超过 36,000 字时，`prompt-context.txt` 只包含同一条最新用户正文，不包含历史、角色标签或上游 Agent 指令。
> - **原图直传**：两个模型均声明支持图片输入；最后一条用户消息中的 PNG、JPEG、WebP、GIF 原图通过 Hark 文件控件上传，不再由 Magpie 的视觉回退模型转成文字描述。
> - 响应始终作为普通助手文本返回，不把文本解析成 `tool_calls`，也不代表本地客户端执行工具。

---

hark.com 没有公开 API，且受 Cloudflare 保护。本插件自带本机轻量引擎，通过 Chrome DevTools Protocol (CDP) 驱动真实浏览器页面：
- 将 Magpie 发来的 OpenAI 兼容 Chat Completions 请求自动转换为网页会话；
- 实时捕获流式输出并回传给客户端；
- 自动读取 Hark 的 Billing Summary 额度数据并生成 Magpie 额度卡片。

## 环境要求

- [Magpie](https://github.com/yetone/magpie)
- 本机装有 Chrome、Edge、Chromium 或 Brave 中的任意一个。
- 能够正常访问 hark.com 的网络（支持通过代理设置）。

## 安装

```sh
# 本地加载插件
magpie plugin add ./magpie-hark-web

# 登录账号
magpie plugin login hark-web
```

想登录多个账号，可以多登录几次；Magpie 会自动进行多账号管理与轮换调度。

## 使用方式与适用场景

```sh
# 测试连通性（发送普通问答，检查调用链路）
magpie provider test hark-web

# 在支持纯对话模式的客户端中使用（纯问答 / 代码生成可正常使用）
# 例如直接使用 OpenAI SDK：base_url="http://127.0.0.1:18622/v1"
```

也可以在任何兼容 OpenAI 格式的客户端中使用 `http://127.0.0.1:18622/v1` 作为接口基地址（认证头 `Authorization: Bearer <engine.key>`，账号头 `X-Hark-Account: <handle>`）。

- **纯问答 / 代码生成**：通过 OpenAI SDK、普通 Chat 客户端发送对话请求，可稳定正常返回（支持多气泡与摘要卡片完整 Markdown 提取、超 36,000 字自动转为 `prompt-context.txt` 附件绕过输入框 40,000 字限制）。摘要卡片在网页只显示折叠预览时，客户端仍接收完整卡片正文；全文尚未就绪时会继续等待，避免只返回预览或漏掉后续内容。
- **Agent 客户端中的聊天**：Codex、OpenCode 等客户端仍可发送普通问答，但本插件只把最后一条用户消息交给 Hark，不转发客户端历史、系统/开发者指令或工具数据。插件不提供工具调用或本地操作能力。

## 登录方式

插件提供了多种灵活的登录方式：

### 方式 1：浏览器弹窗登录（默认）
在 Magpie 账号页面选择 `hark-web` 登录，引擎会自动打开一个浏览器窗口加载 `https://hark.com/chat`。在窗口中完成登录后，引擎会自动提取 Session Cookie、验证连通性并保存账号，随后自动关闭登录窗口。

### 方式 2：直接导入已有 Chrome 会话（推荐）
如果你日常的 Chrome 已经登录了 hark.com，可以使用内置的导入工具一键导入：
```sh
# 1. 启动 Chrome 时开启调试端口（如已开启，直接跳过此步）：
# Windows: chrome.exe --remote-debugging-port=9222
# macOS: /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222

# 2. 运行导入脚本：
node engine/import-chrome.mjs 9222
```

### 方式 3：直接粘贴 Cookie / Session Token
在 Magpie 添加账号选择 `账号 ID 或 Cookie（高级/导入）` 时，可以直接粘贴你在已登录 Chrome 控制台中复制的 Cookie 字符串（包含 `__Secure-hark.session_token`），插件会自动解析并完成登录绑定。

## 数据目录与安全

账号凭证仅保存在本机当前用户数据目录下，文件权限为当前用户私有：

| 系统 | 数据目录 |
|---|---|
| Windows | `%APPDATA%\hark-web` |
| macOS | `~/Library/Application Support/hark-web` |
| Linux | `~/.local/share/hark-web` |

目录结构：
- `accounts.json`：保存账号凭证与有效期限
- `engine.key`：Magpie 与本机引擎通信的密钥
- `engine.log`：请求与运行日志（自动轮转）

## 纯聊天转发与工具字段

本插件只转发最后一条 `role=user` 消息的完整正文。它按 OpenAI 消息边界选择内容，不会用关键字扫描或删除用户正文中的代码、XML、引用等内容：
1. 不发送先前的用户消息、任何 assistant 消息以及 system、developer、tool 等其他角色；
2. 不添加“用户”“助手”等角色标题或多轮包装；
3. 安全忽略请求级 `tools`、`tool_choice` 等字段，不注入工具提示词；
4. stream 与非 stream 响应均返回普通助手文本，`finish_reason` 为 `stop`；
5. 没有用户消息，或最后一条用户消息为空/不支持时返回 HTTP 400，不回退发送更早的问题。

短正文就是最新用户消息的原有文本。长文本附件使用相同的消息选择，`prompt-context.txt` 也只包含该消息；网页会话持久化、登录和额度逻辑不受影响。

### 图片输入

- 支持 OpenAI `image_url`（对象或字符串）和 `input_image`，以及 Anthropic base64 `image.source`；支持纯图片消息和最多 4 张图片。
- data URL 保留原始字节和 MIME；公网 HTTP/HTTPS 图片 URL 下载后上传，支持 PNG、JPEG、WebP、GIF，单张最大 20 MiB。
- 不接受 `file://` 或其他本地路径；远程 URL 不允许凭据、重定向、本机或私网地址，响应必须通过图片格式与 MIME 校验。图片只在内存中传递，不写临时图片文件，也不在日志中输出 base64。
- 如果上游已把原图替换为“某模型描述了此图片”的文字，插件无法恢复原图。更新插件并重新加载模型能力后，需要重新发送原图；不要修改 Magpie 的全局视觉回退设置。

0.2.4 修复了图片已经上传成功、插件却报“图片附件上传未完成”的问题：按每个附件的实际完成状态等待，图片和文本附件都只计数一次，等待全部附件完成后才发送。失败请求会移除本次创建的附件；已有网页草稿附件不会被删除或夹带发送，此时请先在网页处理已有附件再重试。长文本附件失败会报错，不再降级发送截短正文。

本版已在隔离 Hark 页面用无敏感信息的合成 PNG 验证真实上传、多图、慢上传和失败后的重试，以及图片与文本混合附件；没有发送聊天消息或验证模型生成回复。附件识别依赖 Hark 网页的 DOM 和 React 附件状态，网页变动可能需要后续适配。

已安装此 GitHub 来源的用户运行 `magpie plugin update`（此命令更新全部已安装插件），然后重启 Magpie/Pi 客户端并重新发送原图；首次安装此来源使用 `magpie plugin add github:libohan-ha/hark-magpie`。本地托管引擎在重新加载插件时按版本自动更换；自行配置外部引擎的用户需同步更新外部引擎。

## 额度卡片（Usage Card）

插件会自动调用 Hark 的 `/api/billing/summary` 接口，展示实时额度信息：
- **每日 Token**：当日已消耗量、总限额与次日刷新时间。
- **周期额度池**：当前订阅周期内的 Token 用量与周期重置时间。
- **方案类型**：显示当前账号对应的会员方案（如 Hark Pro）。

## 复用日常 Chrome（推荐，不新开第二个 Chrome 进程）

本插件默认会在每次发送请求时自动探测并复用你**平时正在使用的 Chrome / Edge / Chromium / Brave**（后台静默标签页，不会弹窗、也不会关闭你的浏览器）。

### 如何让平时用的 Chrome 支持自动复用（仅需一次设置）

1. 在你平时使用的 Chrome 地址栏打开：`chrome://inspect/#remote-debugging`
2. 勾选 / 开启 **“允许远程调试”（Allow remote debugging）**
3. 首次有请求连接时，Chrome 会在浏览器窗口弹出 **“允许远程调试？（Allow remote debugging?）”** 安全确认框，点击 **允许（Allow）** 即可（超时约 15 秒；点击后插件会保持连接复用，不需要每次请求都再开新进程或反复确认）

> 提示：
> - 如果弹窗未及时确认超时，或者 Chrome 未开启远程调试，插件会自动回退到内置的隐藏浏览器模式，不会报错阻塞。
> - 多账号场景下，主账号会直接复用你当前 Chrome 的上下文；如果同一个引擎里同时有不同账号，其余账号会自动使用独立上下文以避免串号。

## 环境变量配置（可选）

- `HARK_WEB_ENGINE_PORT`：自定义本地引擎监听端口（默认 `18622`）
- `HARK_WEB_REUSE_CHROME`：是否自动探测并复用已运行的 Chrome（默认开启；设为 `0` 禁用，强制使用独立浏览器进程）
- `HARK_WEB_CHROME`：指定 Chrome 可执行文件路径
- `HARK_WEB_CHROME_PORT`：指定已运行 Chrome 的 CDP 调试端口（会自动尝试 `/json/version` 与 `DevToolsActivePort`）
- `HARK_WEB_BROWSER`：当回退到独立浏览器时的运行模式，可选 `hidden`（默认后台隐藏窗口，推荐）、`headless`（无头模式）、`show`（显示窗口）
- `HARK_WEB_PROXY`：指定代理地址（如 `http://127.0.0.1:7890`，或设为 `direct` 直连）
- `HARK_WEB_IDLE_MIN`：闲置多长时间自动释放后台标签页/浏览器（默认 60 分钟）
