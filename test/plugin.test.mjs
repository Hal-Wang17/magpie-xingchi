import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { browserArgs, findBrowser, profileRoot, resolveBrowserProxy } from "../browser.mjs"
import { parseSession, siteClient } from "../client.mjs"
import { DISPLAY_NAME, PROVIDER, XingchiPlugin } from "../index.mjs"
import { inferModelProtocol, protocolForModel } from "../models.mjs"
import { remainingBlindBoxes, remainingLotteryDraws, runAllRewards } from "../rewards.mjs"

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

test("浏览器路径与 Magpie 宿主代理参数：Chrome 优先、直连不走宿主机代理", async () => {
  assert.equal(profileRoot({ LOCALAPPDATA: "C:/Local" }, "win32"), join("C:/Local", "magpie", "xingchi-browser"))
  assert.equal(findBrowser({ XINGCHI_BROWSER: "C:/Windows/System32/notepad.exe" }, "win32"), "C:/Windows/System32/notepad.exe")

  const magpieGlobals = { [Symbol.for("magpie.spawnedBy")]: () => "xingchi" }
  const direct = await resolveBrowserProxy("https://xingchiapi.com/login", {
    env: { MAGPIE_HTTPS_PROXY: "http://127.0.0.1:7897" },
    globals: magpieGlobals,
    probe: async () => ({ https: "", http: "", all: "", no: "" }),
  })
  assert.deepEqual(direct, { mode: "direct", args: ["--no-proxy-server"] })
  assert.ok(browserArgs("C:/tmp/p", 9222, "https://xingchiapi.com/login", { proxyArgs: direct.args }).includes("--no-proxy-server"))
})

test("模型原生协议映射：Claude/Gemini/OpenAI/其他家族分别走对应原生端点", () => {
  assert.equal(inferModelProtocol("claude-opus-4-6"), "@ai-sdk/anthropic")
  assert.equal(inferModelProtocol("gemini-3.1-pro"), "@ai-sdk/google")
  assert.equal(inferModelProtocol("gpt-6.1-sol"), "@ai-sdk/openai")
  assert.equal(inferModelProtocol("deepseek-v4.1-flash"), "@ai-sdk/openai-compatible")

  assert.equal(protocolForModel("gemini-3.1-pro", "https://api.xingchiapi.com/v1").url, "https://api.xingchiapi.com/v1beta")
  assert.equal(protocolForModel("claude-opus-4-6", "https://api.xingchiapi.com/v1").url, "https://api.xingchiapi.com/v1")
})

test("转盘与盲盒边界计算：遵守 daily_limit 与可用次数上限", () => {
  assert.equal(remainingLotteryDraws({ enabled: true, available_tickets: 5, daily_limit: 3, draws_today: 1, remaining_today: 2 }), 2)
  assert.equal(remainingLotteryDraws({ enabled: true, available_tickets: 5, daily_limit: 3, draws_today: 3, remaining_today: 0 }), 0)
  assert.equal(remainingLotteryDraws({ enabled: true, available_tickets: 4, daily_limit: 0, draws_today: 0 }), 4)
  assert.equal(remainingLotteryDraws({ enabled: false, available_tickets: 10 }), 0)
  assert.equal(remainingBlindBoxes({ enabled: true, available: 2 }), 2)
  assert.equal(remainingBlindBoxes({ enabled: false, available: 2 }), 0)
})

test("端到端集成：网页令牌登录、多协议路由、自动签到 + 转盘连抽（含 LOTTERY_BUSY 重试与抽中盲盒）+ 自动开盲盒 + Agent2API 选项契约", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xingchi-plugin-test-"))
  try {
    let balance = 10.0
    let dedicatedBalance = 2.0
    let claimedToday = false
    let availableTickets = 2
    let drawsToday = 0
    const dailyLimit = 5
    let availableBlindBoxes = 1
    let usedBlindBoxes = 0
    let drawCalls = 0
    let busyOnce = true
    const authHeaders = {}

    const mockFetch = async (input, init = {}) => {
      const reqUrl = input instanceof Request ? input.url : String(input)
      const u = new URL(reqUrl)
      const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase()
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined))

      if (u.origin === "https://xingchiapi.com") {
        if (u.pathname === "/api/v1/auth/me") {
          return jsonResp({
            code: 0,
            data: { id: 42, email: "star@example.com", balance, dedicated_balance: dedicatedBalance },
          })
        }
        if (u.pathname === "/api/v1/groups/available") {
          return jsonResp({
            code: 0,
            data: [
              { id: 1, name: "公益默认", status: "active", platform: "openai", rate_multiplier: 1, balance_source: "wallet" },
              { id: 2, name: "专属Claude", status: "active", platform: "anthropic", rate_multiplier: 1, balance_source: "dedicated" },
            ],
          })
        }
        if (u.pathname === "/api/v1/keys" && method === "GET") {
          return jsonResp({
            code: 0,
            data: {
              items: [
                { id: 10, name: "k1", key: "sk-xingchi-g1", group_id: 1, status: "active" },
                { id: 11, name: "k2", key: "sk-xingchi-g2", group_id: 2, status: "active" },
              ],
              page: 1,
              page_size: 100,
              total: 2,
              pages: 1,
            },
          })
        }
        if (u.pathname === "/api/v1/user/checkin" && method === "GET") {
          return jsonResp({
            code: 0,
            data: { enabled: true, claimed_today: claimedToday, amount: 5, total_count: claimedToday ? 8 : 7 },
          })
        }
        if (u.pathname === "/api/v1/user/checkin" && method === "POST") {
          if (claimedToday) {
            return jsonResp({ code: 400, reason: "CHECKIN_ALREADY_CLAIMED", message: "今天已经签到过了" }, 400)
          }
          claimedToday = true
          balance += 5.0
          return jsonResp({
            code: 0,
            data: {
              amount: 5.0,
              status: { enabled: true, claimed_today: true, amount: 5, total_count: 8 },
            },
          })
        }
        if (u.pathname === "/api/v1/lottery" && method === "GET") {
          return jsonResp({
            code: 0,
            data: {
              enabled: true,
              available_tickets: availableTickets,
              available_blind_boxes: availableBlindBoxes,
              consume_per_ticket: 50,
              consumed_toward_next: 20,
              total_tickets: 4,
              used_tickets: 2 + drawsToday,
              daily_limit: dailyLimit,
              draws_today: drawsToday,
              remaining_today: Math.max(0, dailyLimit - drawsToday),
              reset_at: "2026-12-28T00:00:00+08:00",
              prizes: [],
              recent_draws: [],
            },
          })
        }
        if (u.pathname === "/api/v1/lottery/draw" && method === "POST") {
          if (busyOnce) {
            busyOnce = false
            return jsonResp({ code: 429, reason: "LOTTERY_BUSY", message: "上一次抽奖还在处理" }, 429)
          }
          if (availableTickets <= 0) {
            return jsonResp({ code: 400, reason: "LOTTERY_NO_TICKET", message: "没有机会" }, 400)
          }
          drawCalls += 1
          availableTickets -= 1
          drawsToday += 1
          if (drawCalls === 1) {
            // 1st spin: win +3.5 balance
            balance += 3.5
            return jsonResp({
              code: 0,
              data: {
                prize_index: 1,
                prize_kind: "balance",
                prize_amount: 3.5,
                available_tickets: availableTickets,
                available_blind_boxes: availableBlindBoxes,
                draws_today: drawsToday,
                remaining_today: dailyLimit - drawsToday,
              },
            })
          }
          // 2nd spin: win blind_box +1!
          availableBlindBoxes += 1
          return jsonResp({
            code: 0,
            data: {
              prize_index: 4,
              prize_kind: "blind_box",
              prize_amount: 0,
              available_tickets: availableTickets,
              available_blind_boxes: availableBlindBoxes,
              draws_today: drawsToday,
              remaining_today: dailyLimit - drawsToday,
            },
          })
        }
        if (u.pathname === "/api/v1/lottery/blind-box" && method === "GET") {
          return jsonResp({
            code: 0,
            data: {
              enabled: true,
              available: availableBlindBoxes,
              total: availableBlindBoxes + usedBlindBoxes,
              used: usedBlindBoxes,
              wheel_chance: 0.15,
              reset_at: "2026-12-28T00:00:00+08:00",
              prizes: [],
              recent_opens: [],
            },
          })
        }
        if (u.pathname === "/api/v1/lottery/blind-box/open" && method === "POST") {
          if (availableBlindBoxes <= 0) {
            return jsonResp({ code: 400, reason: "BLIND_BOX_NO_CHANCE", message: "暂无盲盒" }, 400)
          }
          availableBlindBoxes -= 1
          usedBlindBoxes += 1
          if (usedBlindBoxes === 1) {
            // 1st box: +4.0 regular balance
            balance += 4.0
            return jsonResp({
              code: 0,
              data: { prize_index: 0, prize_kind: "balance", prize_amount: 4.0, available: availableBlindBoxes },
            })
          }
          // 2nd box (won from lottery!): +6.0 dedicated balance
          dedicatedBalance += 6.0
          return jsonResp({
            code: 0,
            data: { prize_index: 2, prize_kind: "dedicated", prize_amount: 6.0, available: availableBlindBoxes },
          })
        }
        if (u.pathname === "/api/v1/user/dedicated-balance") {
          return jsonResp({
            code: 0,
            data: { enabled: true, balance: dedicatedBalance, spend_groups: ["专属Claude"], week_end: "2026-12-28T00:00:00+08:00" },
          })
        }
        if (u.pathname === "/api/v1/user/welfare") {
          return jsonResp({
            code: 0,
            data: { rebate: { enabled: true, spent: 120, rebated: 15, next_spend: 200, tiers: [] } },
          })
        }
      }

      if (u.origin === "https://api.xingchiapi.com") {
        if (u.pathname === "/v1/models") {
          const auth = headers.get("authorization")
          if (auth === "Bearer sk-xingchi-g1") {
            return jsonResp({ data: [{ id: "gpt-6.1-sol" }, { id: "gemini-3.1-pro" }] })
          }
          if (auth === "Bearer sk-xingchi-g2") {
            return jsonResp({ data: [{ id: "claude-opus-4-6" }] })
          }
        }
        if (u.pathname === "/v1/responses" && method === "POST") {
          authHeaders.openai = headers.get("authorization")
          return jsonResp({ id: "resp_1", output: [] })
        }
        if (u.pathname === "/v1/messages" && method === "POST") {
          authHeaders.anthropic = headers.get("x-api-key")
          return jsonResp({ id: "msg_1", content: [] })
        }
        if (u.pathname === "/v1beta/models/gemini-3.1-pro:streamGenerateContent" && method === "POST") {
          authHeaders.gemini = headers.get("x-goog-api-key")
          return jsonResp({ candidates: [] })
        }
      }

      throw new Error(`Unexpected fetch: ${method} ${reqUrl}`)
    }

    // Simulate Agent2API strict lowercase option host
    const OPTION_KEY_RE = /^[a-z0-9_-]{1,40}$/
    let defs = []
    const magpieHost = {
      options: () => Object.fromEntries(defs.map(o => [o.key, o.default === true])),
      option: (id, key) => magpieHost.options(id)[key] === true,
    }

    const plugin = await XingchiPlugin(
      { directory: dir, magpie: magpieHost },
      { fetch: mockFetch, busyDelayMs: 5 },
    )

    assert.equal(plugin.provider.id, PROVIDER)
    assert.ok(plugin.auth.icon.startsWith("data:image/svg+xml;base64,"))
    assert.ok(Array.isArray(plugin.auth.options) && plugin.auth.options.length === 6)
    for (const opt of plugin.auth.options) {
      assert.match(opt.key, OPTION_KEY_RE, `option key "${opt.key}" must match Agent2API regex`)
      assert.ok(typeof opt.label === "string" && opt.label.length > 0 && opt.label.length <= 60)
    }
    defs = plugin.auth.options

    const cfg = {}
    await plugin.config(cfg)
    assert.equal(cfg.provider.xingchi.name, DISPLAY_NAME)
    assert.equal(cfg.provider.xingchi.api, "https://api.xingchiapi.com/v1")

    // Authorize via web token method (Method 1)
    const tokenMethod = plugin.auth.methods[1]
    const authRes = await tokenMethod.authorize({
      accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjIwMDAwMDAwMDB9.sig",
      refreshToken: "refresh_tok_456",
    })
    assert.equal(authRes.type, "success")
    assert.equal(authRes.key, "sk-xingchi-g1")
    const getAuth = async () => authRes

    // Models discovery & multi-group native protocol routing
    const catalog = await plugin.provider.models(cfg.provider.xingchi, { auth: authRes })
    assert.equal(catalog["gpt-6.1-sol"].api.npm, "@ai-sdk/openai")
    assert.equal(catalog["claude-opus-4-6"].api.npm, "@ai-sdk/anthropic")
    assert.equal(catalog["gemini-3.1-pro"].api.npm, "@ai-sdk/google")

    const loaded = await plugin.auth.loader(getAuth)
    await loaded.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    await loaded.fetch("https://api.xingchiapi.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] }),
    })
    await loaded.fetch("https://api.xingchiapi.com/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }),
    })
    assert.equal(authHeaders.openai, "Bearer sk-xingchi-g1")
    assert.equal(authHeaders.anthropic, "sk-xingchi-g2")
    assert.equal(authHeaders.gemini, "sk-xingchi-g1")

    // Run checkin() -> claims +$5 checkin, spins 2x (+$3.5 + 1 blind box, retrying LOTTERY_BUSY), opens 2 boxes (+$4 balance + $6 dedicated)!
    const ckRes = await plugin.auth.checkin(getAuth)
    assert.equal(ckRes.outcome, "claimed")
    assert.equal(ckRes.credit, 12.5) // 5 + 3.5 + 4
    assert.match(ckRes.message, /签到 \+\$5/)
    assert.match(ckRes.message, /转盘 2 次/)
    assert.match(ckRes.message, /盲盒 2 个/)
    assert.equal(balance, 22.5)
    assert.equal(dedicatedBalance, 8.0)
    assert.equal(availableTickets, 0)
    assert.equal(availableBlindBoxes, 0)

    // Usage card renders updated wallet balance, dedicated balance, checkin, lottery/blind-box, and welfare rebate windows
    const usageRes = await plugin.auth.usage(getAuth)
    assert.equal(usageRes.user, "star@example.com")
    assert.equal(usageRes.balance, "22.50 USD")
    assert.ok(usageRes.windows.some(w => w.name === "专属余额" && w.balance === 8))
    assert.ok(usageRes.windows.some(w => w.name === "每日签到" && /今日已签到/.test(w.display)))
    assert.ok(usageRes.windows.some(w => w.name === "转盘与盲盒" && /转盘 0 次 · 盲盒 0 个/.test(w.display)))
    assert.ok(usageRes.windows.some(w => w.name === "阶梯返利" && /已返 \+\$15/.test(w.display)))

    // When a new ticket appears later (after spending), usage() automatically advances lottery + blind-box!
    availableTickets = 1
    drawCalls = 1 // next spin wins a blind box
    const usageAuto = await plugin.auth.usage(getAuth)
    assert.equal(availableTickets, 0)
    assert.equal(availableBlindBoxes, 0)
    assert.equal(dedicatedBalance, 14.0) // opened the newly won blind box!
    assert.ok(usageAuto.windows.some(w => w.name === "专属余额" && w.balance === 14))

    // Helper sanity
    const parsed = parseSession('{"access_token":"abc","refresh_token":"def"}')
    assert.equal(parsed.access_token, "abc")
    assert.equal(parsed.refresh_token, "def")
    const c = siteClient("https://xingchiapi.com", "https://api.xingchiapi.com/v1", undefined, mockFetch)
    const r = await runAllRewards({ api: c, token: "t", busyDelayMs: 1 })
    assert.equal(r.outcome, "done")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
