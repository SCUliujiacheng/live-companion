# 直播搭子

给 B 站观众使用的 **Windows 桌面陪聊助手**。登录自己的 B 站账号、连接 AI、打开主播的直播间，结合主播声音和新弹幕生成简短接话。默认通过 **ChatGPT 账号登录 + 本地声音识别** 使用，也保留自行填写 API 的方式。支持确认后发送和可取消倒计时的自动接话。

**[下载 Windows x64 安装包](https://github.com/SCUliujiacheng/live-companion/releases/download/v0.2.5/LiveCompanion-Setup-0.2.5-x64.exe)**，或到 [发行页](https://github.com/SCUliujiacheng/live-companion/releases/tag/v0.2.5) 下载便携版与校验值。程序按 [MIT 许可证](LICENSE) 免费开放，可以把安装包分享给朋友；每个人使用自己的 B 站账号和 AI 账号或 API Key。无需 Chrome 商店、浏览器开发者模式、Node.js 或自建服务器。ChatGPT 路线使用账号获准的模型与用量；API 路线由对应服务商单独计费，不含无限免费调用。

[查看发行文件](https://github.com/SCUliujiacheng/live-companion/releases) · [Windows 上手指南](docs/WINDOWS-QUICKSTART.md) · [隐私说明](PRIVACY.md) · [反馈问题](https://github.com/SCUliujiacheng/live-companion/issues)

## 安装与第一次使用

桌面版面向 Windows x64，提供以下两种文件。请在 [Releases](https://github.com/SCUliujiacheng/live-companion/releases) 确认该次发布实际附带的文件；旧扩展 ZIP 不能替代桌面安装包。

| 文件 | 用途 |
| --- | --- |
| `LiveCompanion-Setup-0.2.5-x64.exe` | 安装版，安装到当前 Windows 用户，创建桌面和开始菜单快捷方式。 |
| `LiveCompanion-Portable-0.2.5-x64.exe` | 便携启动版，直接运行。应用数据仍保存在当前用户的应用数据目录，并非全部保存在 EXE 旁边。 |

1. 安装或运行程序，在左侧 B 站页面通过 B 站自己的登录入口登录。应用使用独立登录状态，已有 Chrome / Edge 登录不会被自动导入。
2. 在顶部粘贴 `https://live.bilibili.com/房间号`，或直接输入房间号，点击「打开直播间」。确认直播正在播放，能听到主播声音。
3. 打开右侧「AI 设置」，保持「登录账号」，点击 **Continue with ChatGPT**，在官方页面自行完成登录和授权。点击「下载并准备识音模型」，首次约下载 80 MB，之后复用本地模型。
4. 选择「自动接话」并点「开始陪聊」。搭子会识别当前 B 站账号，有合适的回复就倒计时发送。账号识别失败时可在设置中填写自己的准确昵称。
5. 想跳过某一句时点「这句不发」，离开直播间时点「结束」。如需逐句预览，在开始前选择「我来确认」即可。

程序不提供预置密钥，也不会自动创建服务商账号或 API Key。当前测试包未做代码签名，Windows 可能显示发布者未知；请从本项目 Release 获取文件。

## AI 如何连接

设置页提供两条独立路线，选择会即时保存；切换路线、账号或模型前先结束陪聊。

| 接入方式 | 聊天 | 听懂声音 | 需要准备 |
| --- | --- | --- | --- |
| 登录账号（默认） | ChatGPT 账号授权的模型和用量 | 本机识音模型 | 官方登录授权、首次下载模型，无需 API Key。 |
| 填写 API | 自选 OpenAI 兼容聊天服务 | 选择本机识音，或填写兼容转写服务 | 本机识音只需聊天服务的地址、Key 和模型。 |

ChatGPT 显示「已登录，待授权用量」时，点击「授权 ChatGPT 用量」继续。连接后可选模型、测试聊天、打开用量页面，也可换账号；可用模型与额度以账号实际状态为准。其他服务商的网页登录适配尚未实现，当前可通过兼容 API 接入。

选择「填写 API」后，若只有一个聊天 Key，选本地识音并下载模型。使用云端转写时再填写第二组配置。

| 设置 | 默认值 |
| --- | --- |
| 聊天 Base URL | `https://api.openai.com/v1` |
| 聊天模型 | `gpt-4.1-mini` |
| 语音转写 Base URL | `https://api.openai.com/v1` |
| 语音转写模型 | `gpt-4o-mini-transcribe` |
| API Key | 在程序中自行填写，源码及发行包不包含用户密钥。 |

聊天与转写可独立使用不同服务。服务需兼容对应的 OpenAI HTTP 格式：聊天使用 `POST /chat/completions`；转写使用 `POST /audio/transcriptions`，接受 multipart WAV 文件，返回带 `text` 字段的 JSON。Base URL 填到 `/v1` 等公共前缀，不要填写完整的 `/chat/completions` 路径。支持 HTTPS，以及 localhost / 127.0.0.1 / ::1 的本机 HTTP 服务。

「保存并测试聊天」发送很短的真实测试请求，会产生少量 API 用量。「保存并检查转写连接」只检查 `/models` 认证和模型可见性，**不代表实际音频转写已经成功**。部分兼容服务不提供模型列表，需按服务文档核对；实际转写从开始陪聊后进行。

Codex 用于本项目开发与模拟联调；当前开发对话不会自动连接到安装后的程序。程序中的 ChatGPT 需要你单独完成官方登录和用量授权，API 路线则需要自行填写 Key。

## 账号、密钥和本机数据

- **B 站登录**：由应用内独立的 Chromium 会话保存，下次启动可复用。程序不复制已有浏览器配置，不提取登录 Cookie 值，也不把登录状态交给 AI。
- **ChatGPT 连接**：由系统浏览器打开官方 OAuth 页面。应用主进程使用 Windows 系统加密保存授权凭据；设置界面不接收令牌，也不读取外部浏览器的登录 Cookie。
- **本地识音**：模型下载一次并保留缓存，运行时在本机把直播声音转为文字。
- **默认 API Key**：只留在本次应用运行内存，完全退出程序后需要重新填写。普通设置会保存。
- **记住 API Key**：主动勾选后，通过 Windows 系统加密保存在当前用户的数据目录。系统加密不可用时，拒绝持久保存密钥。
- **「清除聊天设置、API 与上下文」**：停止陪聊并清除昵称、聊天偏好、API 设置、Key 和本次记录；保留 B 站登录、ChatGPT 连接、AI 路线选择与识音模型。
- **「断开 ChatGPT」**：清除当前账号的本机凭据，并尝试撤销官方授权。多个已保存账号需分别选择并断开。
- **顶部「退出 B 站」**：确认后停止陪聊，清除应用内 B 站 Cookies 和网页本地存储；保留 AI 连接与设置。

数据保存在 Electron `userData` 目录，Windows 通常位于 `%APPDATA%\直播搭子\`。`settings.json` 保存聊天与 API 设置，`ai-settings.json` 保存 AI 路线与模型选择；账号凭据和识音模型在各自子目录中。分享安装包即可，不要一起分享个人应用数据目录。

ChatGPT 路线在本机转写声音，将文字上下文和弹幕交给 ChatGPT；选择本地识音时声音留在电脑，选择转写 API 时声音片段会交给该服务；两种方式都会把文字交给聊天服务。程序没有开发者运营的数据服务器，不把音频保存为录音文件。第三方的数据处理规则由该服务决定，详见 [隐私说明](PRIVACY.md)。

## 挂着陪聊时

- 最小化窗口可以继续运行；电脑需要保持开机联网，直播页面保持播放。关闭主窗口会结束陪聊并退出，不会隐藏到托盘继续运行。
- 系统睡眠、休眠、关机或网络中断会使陪聊中断，不能在关机后继续。恢复后检查状态，需要时重新开始。
- 默认至少间隔 45 秒，每条最多 30 字。这是发言限制，不是固定发言周期；模型可以选择安静。
- 「暂停陪聊」取消生成与待发回复；「结束」还会释放音频捕获。主播唱歌时可手动打开「主播正在唱歌」。自动判断基于转写和弹幕，不能可靠识别所有歌词、背景音乐或说话人。
- 自己的弹幕、主播念弹幕和过期话题会经过过滤，但回复质量仍需实际观察。输入框已有内容或正在获得焦点时，助手拒绝覆盖；发送结果未确认时暂停，不重复点击发送。
- 普通「结束」保留已显示文字供查看；重新开始、清除本机数据或退出应用会清除相应会话记录。

## 测试范围与已知限制

Windows 0.2.5 在 B 站「虚拟日常」聊天直播间连续开了约 5 分钟自动接话。主播和弹幕先讨论一段声音像什么语言，随后转到数学证明，之后又聊回语言。软件收到 40 段本机转写和 727 条观众弹幕，生成 7 条候选，其中 4 条在话题更新时撤回。其余 3 条自动送出，均取得 B 站成功响应和本人弹幕回显。测试期间没有点击逐句发送。

回归测试覆盖 API 配置和请求、草稿保护、重复消息、暂停、换房、离线识音、安装和便携启动。可配置 API 通过本地兼容 HTTP 服务验收，各家付费模型的可用性和回复质量取决于所填服务。快速解说、口音和背景音仍可能造成转写错误。

请在符合 [B 站用户协议](https://www.bilibili.com/blackboard/protocal/licence.html) 和直播间规则的场景中使用网页自动化。B 站网页结构会变化，网页适配不等于官方接口。无法识别弹幕或输入框时，先结束陪聊并检查更新。直播流、音频分段和 API 请求均有延迟，因此不属于零延迟语音助手。

## 浏览器扩展仍可选用

`extension/` 保留 Chrome / Edge 侧边栏版本。可从源码加载该目录，或使用 [0.1.1 扩展测试版](https://github.com/SCUliujiacheng/live-companion/releases/tag/v0.1.1-beta.1) 的 `live-companion.zip`：打开 `chrome://extensions` 或 `edge://extensions`，启用开发者模式并「加载已解压的扩展程序」。扩展要求 Chrome 116+；Edge 实机兼容性仍需确认。

扩展仍使用 API 路线，不提供桌面版的 ChatGPT 账号登录和本地识音。扩展本地存储未额外加密，默认 Key 使用浏览器会话存储；清除数据还会撤销可选 API 站点权限。两个版本的设置与登录独立。扩展尚未上架 Chrome Web Store；`store/` 保留先前的提交准备材料，Windows 使用和朋友之间分享安装包不需要走商店流程。

## 开发与打包

开发需要 Node.js 20+。普通使用者运行发布的 EXE 即可，无需安装这些工具。

```powershell
npm install
npm test
npm run check
npm run desktop:start
```

在 Windows 上构建安装版和便携版：

```powershell
npm run desktop:dist
```

桌面输出目录为 `dist-desktop/`；`npm run package` 继续用于扩展 ZIP。浏览器回归检查使用 Playwright，可通过 `LIVE_COMPANION_BROWSER` 指定 Chromium。缺少浏览器依赖时，相应测试会跳过或提示安装，不能视为已通过浏览器验证。

架构见 [桌面版设计](docs/desktop-design.md) 和 [原扩展设计](docs/design.md)。本项目与 B 站、Google、OpenAI 无官方隶属关系。

