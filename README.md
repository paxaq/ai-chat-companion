# 听屿 · AI 聊天伴侣

为日常交流设计的中文 Web 应用。可直接打字，也可开启全双工语音。基于原有浏览器音频采集和 Azure WebSocket 中继独立开发。

![听屿首页](preview.png)

## 开始使用

使用 Node.js 22.13 或更新版本，在项目目录运行 `npm ci` 和 `npm start`，打开 [本机网页](http://127.0.0.1:4174)。Mac 上安装依赖后也可双击「启动听屿.command」。

服务端从进程环境或 `~/.config/personal-lab/.env` 读取以下配置。不要将真实凭据写进仓库或发到客户端。

| 环境变量 | 用途 |
| --- | --- |
| AZURE_OPENAI_API_KEY | Azure 密钥 |
| AZURE_OPENAI_LIVE_WS_URL | 以 /openai/v1/live/sessions 结尾的 wss 地址 |
| AZURE_OPENAI_LIVE_DEPLOYMENT | GPT-Live 部署名 |
| AZURE_OPENAI_BASE_URL | 以 /openai/v1/ 结尾的 Azure HTTPS 地址 |
| AZURE_OPENAI_LUNA_DEPLOYMENT | 支持 Responses API 的文本模型部署名 |

## 交流方式

- 随便聊聊会跟随话题。听我说侧重倾听，不会定时催促。理清思路帮助梳理想法和下一步。
- 可以设置昵称、主动接话和空闲时限。语音默认 90 秒无互动断开，单次最长 20 分钟。页面切到后台会结束语音。重新拨入是新的语音会话。
- 文字聊天会携带页面内最近 20 条消息，包括可能有误的语音转写。应用不在磁盘保存录音、转写或聊天记录。界面偏好和昵称保存在浏览器本地。新对话或刷新会清空页面聊天内容。
- 语音和文字均由 Azure 处理，可能产生费用。文本请求使用 store=false，服务商仍可能依据其数据政策处理数据。

## 可选的局域网访问

默认仅本机访问。可信家庭网络下，给本机 Wi-Fi 地址配置受信任的 TLS 证书，证书和密钥分别放在 `~/.config/ai-chat-companion/cert.pem` 和 `key.pem`。Mac 运行 `npm run lan`（假定 en0 为 Wi-Fi），使用终端打印的专用地址登录。该链接在服务重启前有效，勿公开分享。也可设置 COMPANION_HOST 和 PORT 后直接运行 node server.mjs。

这是单人使用版本，每个服务实例只允许一条实时语音连接。未配置多用户认证和配额管理，勿直接暴露到公网。
