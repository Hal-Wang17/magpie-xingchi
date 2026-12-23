import { readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { openBrowserSession } from "./browser.mjs"
import { amount, parseSession, siteClient } from "./client.mjs"
import { modelRecordCount, normalizeResponses, packHistory } from "./history.mjs"
import { credentialHash, createToolProbe, MODEL_SPECS, modelEntry, UA_PRESETS } from "./models.mjs"
import {
  buildRewardWindows,
  remainingBlindBoxes,
  remainingLotteryDraws,
  runAllRewards,
  shouldAdvanceRewardsOnUsage,
} from "./rewards.mjs"
import { passwordLogin, passwordPrompts, webSessions } from "./session.mjs"
import { inspectStream } from "./stream-limits.mjs"
import { createLimitStore, limitScope, turnFeedback } from "./turn-limits.mjs"

export const PROVIDER = "xingchi"
export const DISPLAY_NAME = "星驰API"
export const PANEL_SITE = "https://xingchiapi.com"
export const API_SITE = "https://api.xingchiapi.com"
const ICON = `data:image/svg+xml;base64,${readFileSync(new URL("./assets/logo.svg", import.meta.url)).toString("base64")}`
const apiKey = auth => auth?.key ?? auth?.access ?? ""
const panelTokenOf = auth => auth?.panelToken ?? auth?.metadata?.panelToken ?? ""

export const XingchiPlugin = async (input = {}, options = {}) => {
  const fetchImpl = options.fetch ?? input.fetch ?? globalThis.fetch
  const flag = (key, fallback, legacyKey) => {
    if (typeof options[key] === "boolean") return options[key]
    if (legacyKey && typeof options[legacyKey] === "boolean") return options[legacyKey]
    if (typeof input.magpie?.options === "function") {
      const all = input.magpie.options(PROVIDER)
      if (typeof all?.[key] === "boolean") return all[key]
    }
    if (typeof input.magpie?.option === "function") {
      return input.magpie.option(PROVIDER, key) === true
    }
    return fallback
  }

  const baseUrl = new URL(options.baseUrl ?? `${API_SITE}/v1`).href.replace(/\/+$/, "")
  const panelBase = new URL(options.panelBaseUrl ?? PANEL_SITE).href.replace(/\/+$/, "")
  const userAgent = UA_PRESETS[options.userAgent] ?? options.userAgent
  const api = siteClient(panelBase, baseUrl, userAgent, fetchImpl)
  const cache = createLimitStore(input.directory)
  const probe = createToolProbe(baseUrl, userAgent, fetchImpl)
  const signingIn = new Map()
  const claims = new Map()
  const routes = new Map()
  const catalogFile = input.directory ? join(input.directory, "xingchi-groups.json") : undefined
  let catalogWrite = Promise.resolve()
  const scopeOf = auth => credentialHash(JSON.stringify([panelBase, apiKey(auth)]))

  const login = passwordLogin(api.panel, panelBase, [PANEL_SITE, API_SITE])
  const { refresh, withSession, latest } = webSessions({ provider: PROVIDER, client: input.client, login, renew: api.renew })

  async function groupRoutes(token, selectedKey, provision, signal) {
    const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
    const usable = keys.filter(key => key.status === "active" && (!key.expires_at || Date.parse(key.expires_at) > Date.now()) &&
      (!key.quota || key.quota_used < key.quota))
    if (selectedKey && !usable.some(key => key.key === selectedKey && groups.some(group => group.id === key.group_id))) {
      throw new Error("填写的 API Key 不属于此账号的有效分组")
    }
    const groupKeys = {}
    for (const group of groups) {
      const existing = usable.find(key => key.group_id === group.id && key.key === selectedKey) ?? usable.find(key => key.group_id === group.id && key.key)
      if (existing) { groupKeys[group.id] = existing.key; continue }
      if (!provision || keys.some(key => key.group_id === group.id)) continue
      const created = await api.panel("/keys", { token, signal, method: "POST", body: { name: `magpie-xingchi-g${group.id}`, group_id: group.id } })
      if (typeof created?.key !== "string" || !created.key) throw new Error("星驰API 新建密钥后没有返回 API Key")
      groupKeys[group.id] = created.key
    }
    return { groups, groupKeys }
  }

  async function signIn(session, explicitKey = "", signal, verifiedProfile) {
    const profile = verifiedProfile ?? await api.profile(session.access_token, signal)
    const previous = signingIn.get(profile.id) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(async () => {
      const available = await groupRoutes(
        session.access_token,
        explicitKey,
        !explicitKey && flag("create_keys_on_login", true, "createKeysOnLogin"),
        signal,
      )
      const primaryGroup = available.groups.find(group => available.groupKeys[group.id] === explicitKey)?.id ??
        available.groups.find(group => available.groupKeys[group.id])?.id
      let key = explicitKey || (primaryGroup ? available.groupKeys[primaryGroup] : "")
      if (!key) {
        const allKeys = await api.keys(session.access_token, signal)
        const fallback = allKeys.find(k => k.status === "active" && typeof k.key === "string" && k.key)
        if (fallback) key = fallback.key
      }
      if (!key) throw new Error("此账号没有可用的分组 Key，请先在 xingchiapi.com 创建密钥")
      await api.models(key, signal)
      routes.delete(scopeOf({ access: key }))
      return {
        type: "success",
        access: key,
        key,
        refresh: session.refresh_token,
        expires: session.expires_at,
        panelToken: session.access_token,
        accountId: profile.email,
        metadata: {
          userId: profile.id,
          primaryGroup,
          ...available,
          // Mirror panelToken in metadata so Magpie preserves it even if refresh_token was omitted!
          ...(session.access_token ? { panelToken: session.access_token } : {}),
        },
      }
    })
    signingIn.set(profile.id, work)
    try { return await work } finally { if (signingIn.get(profile.id) === work) signingIn.delete(profile.id) }
  }

  async function signInWithPassword(values, signal) {
    const signed = await login(values, signal)
    const session = { access_token: signed.session.panelToken, refresh_token: signed.session.refresh, expires_at: signed.session.expires }
    const result = await signIn(session, String(values.apiKey ?? "").trim(), signal, signed.profile)
    return { ...result, ...signed.saved }
  }

  async function saveRoutes(auth, route) {
    routes.set(scopeOf(auth), route)
    if (!catalogFile) return
    const pending = catalogWrite.catch(() => {}).then(async () => {
      let existing = {}
      try { existing = JSON.parse(await readFile(catalogFile, "utf8")) } catch {}
      existing[scopeOf(auth)] = route
      await mkdir(input.directory, { recursive: true })
      const temporary = `${catalogFile}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(existing) + "\n", { mode: 0o600 })
      await rename(temporary, catalogFile)
    })
    catalogWrite = pending
    await pending
  }

  async function loadRoutes(auth) {
    if (!auth) return undefined
    const cached = routes.get(scopeOf(auth))
    if (cached) return cached
    if (catalogFile) {
      try {
        const stored = JSON.parse(await readFile(catalogFile, "utf8"))[scopeOf(auth)]
        if (stored) { routes.set(scopeOf(auth), stored); return stored }
      } catch {}
    }
    return auth.metadata
  }

  async function models(provider, { auth, signal, refresh: refreshCatalog } = {}) {
    if (!auth) return Object.fromEntries(Object.keys(MODEL_SPECS).map(id => [id, modelEntry({ id }, baseUrl)]))
    const key = apiKey(auth)
    if (!key) return {}
    let route = await loadRoutes(auth)
    if (panelTokenOf(auth) && (refreshCatalog || !route?.groupKeys)) {
      try {
        const discovered = await withSession(auth, token => groupRoutes(token, "", false, signal), signal)
        route = { ...route, ...discovered }
      } catch {}
    }
    let balances
    if (panelTokenOf(auth) && route?.groups?.length) {
      try { balances = await withSession(auth, token => api.profile(token, signal), signal) } catch {}
    }
    const groups = route?.groups?.filter(group => route.groupKeys?.[group.id]) ?? []
    const funded = group => !balances || (group.source === "dedicated" ? (balances.dedicatedBalance ?? 0) > 0 : balances.balance > 0)
    const selections = new Map()
    const modelGroups = {}
    if (!groups.length) {
      for (const model of await api.models(key, signal)) selections.set(model.id, { model, key })
    } else {
      const ordered = [...groups].sort((a, b) => Number(funded(b)) - Number(funded(a)) ||
        Number(b.id === route.primaryGroup) - Number(a.id === route.primaryGroup) || a.rate - b.rate || a.id - b.id)
      let firstError
      for (const group of ordered) {
        let listed
        try { listed = await api.models(route.groupKeys[group.id], signal) } catch (error) { firstError ??= error; continue }
        for (const model of listed) {
          if (selections.has(model.id)) continue
          selections.set(model.id, { model, group, key: route.groupKeys[group.id] })
          modelGroups[model.id] = group.id
        }
      }
      if (!selections.size && firstError) throw firstError
    }
    const result = {}
    const ids = [...selections.keys()]
    let cursor = 0
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (cursor < ids.length) {
        const selection = selections.get(ids[cursor++])
        if (!selection) return
        const support = flag("probe_tool_support", false, "probeToolSupport") ? await probe(selection.key, selection.model.id, signal) : undefined
        result[selection.model.id] = modelEntry(selection.model, baseUrl, selection.group, support, !selection.group || funded(selection.group))
      }
    }))
    if (groups.length) await saveRoutes(auth, { ...route, modelGroups })
    return result
  }

  async function loader(getAuth) {
    const auth = await getAuth()
    if (!apiKey(auth)) return {}
    return {
      // Do not return a fixed baseURL here: each model family declares its own
      // versioned base (…/v1 or …/v1beta) in model.api.url.
      apiKey: apiKey(auth),
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), baseUrl + "/")
        const headers = new Headers(init.headers ?? request?.headers)
        for (const name of ["authorization", "x-api-key", "x-goog-api-key", "cookie", "new-api-user"]) headers.delete(name)
        if (url.origin !== new URL(baseUrl).origin) return fetchImpl(request ?? url, { ...init, headers, redirect: "manual" })
        const current = latest(await getAuth())
        const source = init.body ?? (request?.body ? await request.clone().text() : undefined)
        const isJson = source !== undefined && (typeof source === "string" || source instanceof Uint8Array || source instanceof ArrayBuffer) &&
          !headers.get("content-type")?.includes("multipart")
        let parsed
        if (isJson) { try { parsed = JSON.parse(typeof source === "string" ? source : new TextDecoder().decode(source)) } catch { parsed = undefined } }
        const modelFromPath = decodeURIComponent(url.pathname.match(/\/models\/([^:/]+(?:\/[^:/]+)?):/)?.[1] ?? "")
        const modelId = parsed?.model ?? (modelFromPath || undefined)
        const routing = await loadRoutes(current)
        const group = modelId ? routing?.modelGroups?.[modelId] : undefined
        const key = (group !== undefined ? routing?.groupKeys?.[group] : undefined) || apiKey(current)
        if (!key) throw new Error("此模型的分组密钥不可用，请刷新模型列表或重新登录星驰API")
        const method = init.method ?? request?.method ?? (source === undefined ? "GET" : "POST")
        const settings = { ...init, method, signal: init.signal ?? request?.signal, headers, redirect: "manual" }
        const original = parsed && /\/responses\/?$/.test(url.pathname) && "input" in parsed ? normalizeResponses(parsed) : undefined
        if (!original) {
          const targetUrl = new URL(url)
          const isAnthropic = /\/(?:v1\/)?messages\/?$/i.test(url.pathname)
          const isGemini = /(?:\/v1(?:beta)?)?\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/i.test(url.pathname)
          if (isGemini && !targetUrl.pathname.startsWith("/v1beta/")) {
            targetUrl.pathname = "/v1beta" + targetUrl.pathname.replace(/^\/v1/, "")
          } else if (isAnthropic && !targetUrl.pathname.startsWith("/v1/")) {
            targetUrl.pathname = "/v1" + targetUrl.pathname
          }
          headers.delete("content-length")
          if (isAnthropic) {
            headers.set("x-api-key", key)
            headers.set("authorization", `Bearer ${key}`)
            if (!headers.get("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
            const ua = headers.get("user-agent") ?? ""
            if (!ua.startsWith("claude-cli/")) {
              headers.set("user-agent", userAgent?.startsWith("claude-cli/") ? userAgent : UA_PRESETS.claude)
            }
          } else if (isGemini) {
            headers.set("x-goog-api-key", key)
            headers.set("authorization", `Bearer ${key}`)
            if (targetUrl.searchParams.get("alt") === "sse") headers.set("accept", "text/event-stream")
          } else {
            headers.set("authorization", `Bearer ${key}`)
            if (userAgent) headers.set("user-agent", userAgent)
          }
          return fetchImpl(targetUrl, { ...settings, body: source })
        }
        headers.set("authorization", `Bearer ${key}`)
        if (userAgent) headers.set("user-agent", userAgent)

        const userScope = limitScope(baseUrl, key, original.model, "user")
        const modelScope = limitScope(baseUrl, key, original.model, "model")
        const packed = async () => ({
          ...original,
          input: !flag("history_packing", true, "historyPacking") || !Array.isArray(original.input) ? original.input :
            packHistory(original.input, { user: await cache.get(userScope), model: await cache.get(modelScope) }),
        })
        let body = await packed()
        let retriedUserAgent = false
        let retriedHistory = false
        for (;;) {
          headers.delete("content-length")
          const sentModels = Array.isArray(body.input) ? modelRecordCount(body.input) : 0
          const remember = async feedback => {
            if (feedback.metric === "user") return cache.remember(userScope, "user", feedback.limit)
            if (feedback.limit === undefined && !sentModels) return
            const budget = feedback.limit === undefined ? Math.max(0, Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2) - 5) : Math.max(0, feedback.limit - 5)
            await cache.remember(modelScope, "model", budget)
          }
          const upstream = await fetchImpl(url, { ...settings, body: JSON.stringify(body) })
          const inspected = await inspectStream(upstream, remember, { peek: !retriedHistory || !retriedUserAgent })
          const stream = inspected.response.headers.get("content-type")?.includes("text/event-stream")
          const payload = !stream && (!upstream.ok || upstream.headers.get("content-type")?.includes("json"))
            ? await inspected.response.clone().json().catch(() => undefined) : undefined
          const hasOutput = Boolean(payload?.output?.length || payload?.response?.output?.length)
          const feedback = inspected.feedback ?? (!hasOutput ? turnFeedback(payload) : undefined)
          const code = inspected.code ?? payload?.error?.code
          if (!retriedUserAgent && code === "client_not_allowed" && !hasOutput) {
            retriedUserAgent = true
            headers.set("user-agent", UA_PRESETS.opencode)
            continue
          }
          if (feedback) await remember(feedback)
          if (!feedback || retriedHistory || hasOutput || !flag("history_packing", true, "historyPacking") || !Array.isArray(original.input)) return inspected.response
          const retry = await packed()
          if (retry.input.length >= body.input.length) return inspected.response
          retriedHistory = true
          body = retry
        }
      },
    }
  }

  async function usage(getAuth, _provider, context) {
    const auth = latest(await getAuth())
    if (!auth) return { error: "账号未登录", windows: [] }
    const signal = context?.signal

    if (!panelTokenOf(auth)) {
      const key = apiKey(auth)
      if (!key) return { error: "账号缺少 API Key", windows: [] }
      try {
        const info = await api.json(`${baseUrl}/usage`, { token: key, signal })
        const bal = amount(info.balance ?? info.remaining ?? 0, "余额")
        const usedTotal = Number(info.usage?.total?.actual_cost ?? 0)
        const todayCost = Number(info.usage?.today?.actual_cost ?? 0)
        const windows = [
          {
            name: "账户额度",
            balance: bal,
            amount: usedTotal,
            limit: bal + usedTotal,
            unit: info.unit || "USD",
          },
        ]
        if (todayCost > 0) {
          windows.push({ name: "今日消耗", display: `$${todayCost.toFixed(2)}`, aside: true })
        }
        windows.push({ name: "自动签到 / 转盘 / 盲盒", display: "请使用浏览器网页登录或网页令牌登录后启用", aside: true })
        return {
          plan: info.planName || "仅 API Key",
          balance: `${bal.toFixed(2)} ${info.unit || "USD"}`,
          windows,
        }
      } catch (error) {
        return { error: error.message || "余额读取失败", windows: [] }
      }
    }

    try {
      return await withSession(auth, async token => {
        let [profile, checkinInfo, lotteryInfo, blindBoxInfo, dedicatedInfo, welfareInfo] = await Promise.all([
          api.profile(token, signal),
          api.checkinStatus(token, signal).catch(() => null),
          api.lotteryStatus(token, signal).catch(() => null),
          api.blindBoxStatus(token, signal).catch(() => null),
          api.dedicatedBalance(token, signal).catch(() => null),
          api.welfareStatus(token, signal).catch(() => null),
        ])

        const autoCheckin = flag("auto_checkin", true, "autoCheckin")
        const autoLottery = flag("auto_lottery", true, "autoLottery")
        const autoBlindBox = flag("auto_blind_box", true, "autoBlindBox")

        if (shouldAdvanceRewardsOnUsage({ checkinInfo, lotteryInfo, blindBoxInfo, autoCheckin, autoLottery, autoBlindBox })) {
          const ran = await runAllRewards({
            api,
            token,
            autoCheckin,
            autoLottery,
            autoBlindBox,
            busyDelayMs: options.busyDelayMs,
            signal,
          }).catch(() => null)
          if (ran) {
            if (ran.checkin?.info) checkinInfo = ran.checkin.info
            if (ran.lottery?.info) lotteryInfo = ran.lottery.info
            if (ran.blindBox?.info) blindBoxInfo = ran.blindBox.info
            const [freshProfile, freshDedicated] = await Promise.all([
              api.profile(token, signal).catch(() => profile),
              api.dedicatedBalance(token, signal).catch(() => dedicatedInfo),
            ])
            profile = freshProfile
            dedicatedInfo = freshDedicated
          }
        }

        const windows = [
          {
            name: "账户额度",
            balance: profile.balance,
            unit: "USD",
          },
          ...buildRewardWindows({ checkinInfo, lotteryInfo, blindBoxInfo, dedicatedInfo, welfareInfo }),
        ]

        const actions = [
          {
            id: "run-rewards",
            label: "立即签到 / 抽奖 / 开盲盒",
            labels: { zh: "立即签到 / 抽奖 / 开盲盒", en: "Run Check-in, Lottery & Blind Box" },
          },
        ]

        return {
          user: profile.email,
          plan: "星驰API 公益站",
          balance: `${profile.balance.toFixed(2)} USD`,
          windows,
          actions,
        }
      }, signal)
    } catch (error) {
      return {
        error: error.message || "余额读取失败",
        ...(error.signIn ? { signIn: error.signIn } : {}),
        windows: [],
      }
    }
  }

  async function checkin(getAuth, _provider, context) {
    const auth = latest(await getAuth())
    if (!panelTokenOf(auth)) {
      return { outcome: "ineligible", message: "请使用浏览器网页登录或网页令牌登录后启用自动签到、转盘抽奖与开盲盒" }
    }
    const scope = scopeOf(auth)
    if (claims.has(scope)) return claims.get(scope)

    const task = withSession(auth, async token => {
      const res = await runAllRewards({
        api,
        token,
        autoCheckin: flag("auto_checkin", true, "autoCheckin"),
        autoLottery: flag("auto_lottery", true, "autoLottery"),
        autoBlindBox: flag("auto_blind_box", true, "autoBlindBox"),
        busyDelayMs: options.busyDelayMs,
        signal: context?.signal,
      })
      return {
        outcome: res.outcome,
        credit: res.credit,
        until: res.until,
        message: res.message,
      }
    }, context?.signal)

    claims.set(scope, task)
    try { return await task } finally { if (claims.get(scope) === task) claims.delete(scope) }
  }

  async function action(getAuth, _provider, { id, signal } = {}) {
    const auth = latest(await getAuth())
    if (!panelTokenOf(auth)) throw new Error("请先使用浏览器网页登录或网页令牌登录")
    if (id !== "run-rewards") throw new Error(`未知操作：${id}`)
    return withSession(auth, async token => {
      const res = await runAllRewards({
        api,
        token,
        autoCheckin: true,
        autoLottery: true,
        autoBlindBox: true,
        busyDelayMs: options.busyDelayMs,
        signal,
      })
      return { message: res.message }
    }, signal)
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: DISPLAY_NAME,
        npm: "@ai-sdk/openai",
        api: baseUrl,
        models: Object.fromEntries(Object.keys(MODEL_SPECS).map(id => [id, modelEntry({ id }, baseUrl)])),
      }
    },
    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: 5 * 60 * 1000,
      refresh,
      same(a, b) {
        const idA = a?.metadata?.userId
        const idB = b?.metadata?.userId
        if (idA && idB) return String(idA) === String(idB)
        return undefined
      },
      options: [
        {
          key: "auto_checkin",
          label: "自动每日签到",
          description: "每日北京时间 0 点后自动领取星驰API 每日签到额度。",
          default: true,
          placement: "top",
        },
        {
          key: "auto_lottery",
          label: "自动转盘抽奖",
          description: "检测到本周消耗攒出可用转盘机会且未达每日上限时，自动抽奖并将中奖额度入账。",
          default: true,
          placement: "top",
        },
        {
          key: "auto_blind_box",
          label: "自动开盲盒",
          description: "转盘抽中「盲盒次数+1」或账号有待开盲盒时，自动开盒领取普通余额或专属余额（每周清零前不浪费）。",
          default: true,
          placement: "top",
        },
        {
          key: "create_keys_on_login",
          label: "登录时补建分组密钥",
          description: "网页登录时为尚无密钥的可用分组自动创建 API Key。",
          default: true,
        },
        {
          key: "history_packing",
          label: "长会话历史封装",
          description: "仅在遇到明确轮次上限错误时自动归档较早历史并重试一次。",
          default: true,
        },
        {
          key: "probe_tool_support",
          label: "刷新模型时探测工具能力",
          description: "手动刷新模型列表时发送短请求实测函数调用能力（默认关闭）。",
          default: false,
        },
      ],
      loader,
      usage,
      checkin,
      action,
      methods: [
        {
          type: "oauth",
          label: "浏览器网页登录（推荐 · 支持 Turnstile / LinuxDO，自动签到、转盘与开盲盒）",
          prompts: [],
          async authorize(_values = {}, { signal } = {}) {
            try {
              const browser = await openBrowserSession(`${panelBase}/login`, { signal })
              return {
                url: "",
                method: "auto",
                opened: true,
                instructions: "请在弹出的独立 Chrome 窗口登录星驰API（xingchiapi.com），支持邮箱密码、Turnstile 验证或 LinuxDO 登录，登录后会自动完成接入。",
                async callback(_code, { signal: callbackSignal } = {}) {
                  try {
                    const activeSignal = callbackSignal ?? signal
                    const captured = await browser.session(activeSignal)
                    if (!captured) return { type: "failed", error: "未检测到星驰API 登录会话" }
                    return await signIn(captured, "", activeSignal)
                  } catch (error) {
                    return { type: "failed", error: error.message }
                  } finally {
                    await browser.close().catch(() => {})
                  }
                },
              }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "网页令牌登录（auth_token + refresh_token · 自动签到、转盘与开盲盒）",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "网页 auth_token（或包含 access_token/refresh_token 的 JSON）",
            },
            {
              type: "password",
              key: "refreshToken",
              message: "网页 refresh_token（推荐填写，用于会话自动续期）",
              optional: true,
            },
            {
              type: "password",
              key: "apiKey",
              message: "指定模型 API Key（可选，留空自动复用或补建分组密钥）",
              optional: true,
            },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const session = parseSession(values.accessToken, values.refreshToken)
              return await signIn(session, String(values.apiKey ?? "").trim(), signal)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "邮箱密码登录（仅当站点关闭 Turnstile 验证时可用）",
          prompts: passwordPrompts(),
          async authorize(values = {}, { signal } = {}) {
            try {
              return await signInWithPassword(values, signal)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "仅 API Key（不含自动签到、转盘与开盲盒）",
          prompts: [
            { type: "password", key: "apiKey", message: "星驰API 密钥（sk-…）" },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await api.models(key, signal)
              return {
                type: "success",
                key,
                access: key,
                metadata: { keyId: credentialHash(key) },
              }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
      ],
    },
    provider: { id: PROVIDER, models },
  }
}

export default XingchiPlugin
