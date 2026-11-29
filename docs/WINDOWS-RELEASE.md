本版改进了连续解说时的接话。模型能参考正在观看的直播主题，优先使用和新弹幕对得上的主播原话。下一段语音到来时仍可保留合适的候选，换话题、过期、暂停或换房时会取消。

Windows 版通过 B 站当前登录账号识别自己的弹幕，兼容标准直播页的图标发送按钮。程序用本人的新弹幕回显确认发送结果，已有草稿会受到保护。

下载 `LiveCompanion-Setup-0.2.4-x64.exe` 安装到当前 Windows 用户，或运行 `LiveCompanion-Portable-0.2.4-x64.exe`。安装包未签名，`SHA256SUMS.txt` 提供文件校验值。

在应用里登录 B 站，打开正在播放的直播间。选择 ChatGPT 官方账号授权，或填写兼容聊天 API 的地址、Key 和模型。首次使用本机识音需下载约 80 MB 的模型。选择「自动接话」后点「开始陪聊」即可启用倒计时发送。「我来确认」会把候选留给你决定。无法识别 B 站账号时，设置中可以填写准确昵称。

**云端验证**：Linux 回归测试和 Windows 原生验收均是本次发布的前置步骤。在独立直播页面播放公开合成的中文语音，使用真实 CPU Whisper 识音，与新弹幕组成同一次聊天请求，再通过可控的测试聊天服务返回回复，验证网页收到且只收到一条。另有转写 API、手动发送、草稿保护、暂停、安装与卸载、便携启动以及离线识音回归。

在 Windows 打包版的 34 号房实测中，解说刚提到「二楼前顶」，观众在讨论防守站位。ChatGPT 给出「二楼这波前顶时机挺关键的」，自动模式提交一次，B 站返回成功，程序核对到本人弹幕回显并显示「已发送 1 条」。本轮使用本地 Whisper 与真实 ChatGPT 账号。自填 API 的回归使用兼容 HTTP 测试服务。实际使用请遵守直播间规则和 [B 站用户协议](https://www.bilibili.com/blackboard/protocal/licence.html)。

[Windows 上手指南](https://github.com/SCUliujiacheng/live-companion/blob/v0.2.4/docs/WINDOWS-QUICKSTART.md)
