支持 B 站活动房与标准直播页。实际访问的活动页将播放器和弹幕嵌入子页面，切换到 B 站提供的标准直播页后即可使用顶层弹幕区。新增回归验证切换后的绑定和发送保护。

此版本修复了 Windows 使用系统代理时首次下载本地识音模型超时的问题。ChatGPT 与自填 API 也使用独立的 Chromium 网络会话，遵循系统代理。

下载 `LiveCompanion-Setup-0.2.3-x64.exe` 安装到当前 Windows 用户，或运行 `LiveCompanion-Portable-0.2.3-x64.exe`。安装包未签名，`SHA256SUMS.txt` 提供文件校验值。

**第一次使用**：在应用里登录 B 站，打开正在播放的直播间，填写自己的昵称。选择 ChatGPT 官方账号授权，或填写兼容聊天 API 的地址、Key 和模型。选择本机识音时需首次下载约 80 MB 的模型。先用「我来确认」查看转写和候选回复，再按房间规则选择自动接话。倒计时内可取消，暂停会取消待发回复。

**云端验证**：Linux 回归测试和 Windows 原生验收均是本次发布的前置步骤。在独立直播页面播放公开合成的中文语音，使用真实 CPU Whisper 识音，与新弹幕组成同一次聊天请求，再通过可控的测试聊天服务返回回复，验证网页收到且只收到一条。另有转写 API、手动发送、草稿保护、暂停、安装与卸载、便携启动以及离线识音回归。

**实际使用范围**：ChatGPT 授权与推理、第三方付费 API、真实 B 站账号登录和公开弹幕，需由使用者在自己的账号和房间验收。云端使用合成语音和模拟直播页面，不衡量真实主播口音、背景音乐或网络延迟。请遵守 [B 站用户协议](https://www.bilibili.com/blackboard/protocal/licence.html) 和直播间规则。

[Windows 上手指南](https://github.com/SCUliujiacheng/live-companion/blob/v0.2.3/docs/WINDOWS-QUICKSTART.md)
