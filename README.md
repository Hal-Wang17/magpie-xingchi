# magpie-xingchi

星驰API（[xingchiapi.com](https://xingchiapi.com/) / `https://api.xingchiapi.com`）的 Magpie / Agent2API 供应商插件。

## 功能特性

- **多方式登录**：
  - **浏览器网页登录（推荐）**：Chrome 优先（兜底 Edge）独立临时窗口，完美支持 Cloudflare Turnstile 与 LinuxDO OAuth，自动抓取 `auth_token` / `refresh_token` 并自动续期。
  - **网页令牌登录**：直接填入 `auth_token` 与 `refresh_token`。
  - **邮箱密码登录**：当站点关闭 Turnstile 时可直接登录。
  - **仅 API Key**：纯模型调用模式。
- **自动每日签到**：每日北京时间 0 点后自动调用 `POST /api/v1/user/checkin` 领取每日签到额度。
- **自动转盘抽奖**：读取 `GET /api/v1/lottery`，本周消耗普通余额攒出可用机会且未达 `daily_limit` 时自动循环调用 `POST /api/v1/lottery/draw`，将中奖额度入账或累积盲盒次数。
- **自动开盲盒**：读取 `GET /api/v1/lottery/blind-box`，当转盘抽中「盲盒次数+1」或存在待开盲盒时自动调用 `POST /api/v1/lottery/blind-box/open`，在每周清零前及时开出普通余额与专属余额。
- **原生多协议路由**：自动按模型家族分配原生协议（OpenAI `/v1/responses`、Anthropic `/v1/messages`、Gemini `/v1beta/models/...`、OpenAI Compatible `/v1/chat/completions`）并按分组自动选路。

## 安装

在 Agent2API / Magpie 插件管理中安装本仓库即可。
