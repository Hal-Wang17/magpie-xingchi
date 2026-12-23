export class SiteError extends Error {
  constructor(message, status, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function amount(value, label) {
  if (!(typeof value === "number" || typeof value === "string" && value.trim()) || !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new Error(`星驰API ${label}格式异常`)
  }
  return Number(value)
}

export function parseSession(raw, refresh = "") {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请填写网页 access_token")
  const value = text.startsWith("{") ? JSON.parse(text) : { access_token: text }
  if (typeof value.access_token !== "string" || !value.access_token.trim()) throw new Error("网页令牌缺少 access_token")
  const expires = Number(value.expires_at ?? 0)
  let jwtExpiry = 0
  try { jwtExpiry = JSON.parse(Buffer.from(value.access_token.split(".")[1], "base64url").toString()).exp * 1000 } catch {}
  return {
    access_token: value.access_token.trim(),
    refresh_token: String(value.refresh_token || refresh).trim(),
    expires_at: Number.isFinite(expires) && expires > 0 ? expires : Number.isFinite(jwtExpiry) ? jwtExpiry : 0,
  }
}

export function siteClient(panelBase, baseUrl, userAgent, fetchImpl = globalThis.fetch) {
  async function json(url, { token, method = "GET", body, signal, panel = false } = {}) {
    const response = await fetchImpl(url, {
      method,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined && method !== "POST" ? {} : { "content-type": "application/json" }),
        ...(panel ? { "X-User-UI-Request": "1" } : {}),
        ...(userAgent ? { "user-agent": userAgent } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      redirect: "error",
    })
    let data
    try { data = await response.json() } catch { throw new SiteError(`星驰API 返回非 JSON 响应（HTTP ${response.status}）`, response.status) }
    if (!response.ok || (data.code !== undefined && data.code !== 0)) {
      throw new SiteError(
        data.message ?? data.detail ?? data.error?.message ?? `星驰API HTTP ${response.status}`,
        response.status,
        data.reason ?? data.error?.code ?? data.error ?? data.code,
      )
    }
    return data.code === 0 ? data.data : data
  }

  const panel = (path, options) => json(`${panelBase}/api/v1${path}`, { ...options, panel: true })

  return {
    json,
    panel,
    async profile(token, signal) {
      const value = await panel("/auth/me", { token, signal })
      if (!Number.isSafeInteger(value.id) || typeof value.email !== "string" || !value.email) throw new Error("星驰API 未返回账号标识")
      return {
        id: value.id,
        email: value.email,
        balance: amount(value.balance, "余额"),
        ...(value.dedicated_balance === undefined ? {} : { dedicatedBalance: amount(value.dedicated_balance, "专属余额") }),
      }
    },
    async groups(token, signal) {
      const value = await panel("/groups/available", { token, signal })
      if (!Array.isArray(value) || value.some(group => !Number.isSafeInteger(group.id) || group.id < 1 ||
          typeof group.name !== "string" || !Number.isFinite(Number(group.rate_multiplier)))) throw new Error("星驰API 分组列表格式异常")
      return value.filter(group => group.status === "active" &&
        (!group.platform || ["openai", "anthropic", "gemini"].includes(String(group.platform).toLowerCase()))).map(group => ({
        id: group.id,
        name: group.name,
        rate: Number(group.rate_multiplier),
        maxEffort: group.max_reasoning_effort,
        source: group.balance_source ?? "wallet",
        ...(group.platform ? { platform: String(group.platform).toLowerCase() } : {}),
      }))
    },
    async keys(token, signal) {
      const collected = []
      const known = new Set()
      let total
      let size
      for (let page = 1; ; page++) {
        const value = await panel(`/keys?page=${page}&page_size=100`, { token, signal })
        if (!Array.isArray(value?.items) || value.page !== page || !Number.isSafeInteger(value.total) || value.total < 0 ||
            !Number.isSafeInteger(value.page_size) || value.page_size < 1 ||
            value.pages !== Math.max(1, Math.ceil(value.total / value.page_size)) && !(value.total === 0 && value.pages === 0) ||
            value.items.length !== Math.min(value.page_size, value.total - collected.length)) throw new Error("星驰API 密钥分页不完整，未创建或修改密钥")
        total ??= value.total
        size ??= value.page_size
        if (value.total !== total || value.page_size !== size) throw new Error("星驰API 密钥列表在读取时发生变化，未创建或修改密钥")
        for (const key of value.items) {
          if (!Number.isSafeInteger(key.id) || known.has(key.id) || key.group_id !== null && !Number.isSafeInteger(key.group_id)) throw new Error("星驰API 密钥列表格式异常")
          known.add(key.id)
          collected.push(key)
        }
        if (page >= value.pages) return collected
      }
    },
    async models(key, signal) {
      const value = await json(`${baseUrl}/models`, { token: key, signal })
      if (!Array.isArray(value.data) || value.data.some(model => typeof model.id !== "string" || !model.id)) throw new Error("星驰API 模型列表格式异常")
      return value.data.filter(model => !/^gpt-image/.test(model.id))
    },
    checkinStatus: (token, signal) => panel("/user/checkin", { token, signal }),
    checkinClaim: (token, signal) => panel("/user/checkin", { token, method: "POST", signal }),
    lotteryStatus: (token, signal) => panel("/lottery", { token, signal }),
    lotteryDraw: (token, signal) => panel("/lottery/draw", { token, method: "POST", signal }),
    blindBoxStatus: (token, signal) => panel("/lottery/blind-box", { token, signal }),
    blindBoxOpen: (token, signal) => panel("/lottery/blind-box/open", { token, method: "POST", signal }),
    dedicatedBalance: (token, signal) => panel("/user/dedicated-balance", { token, signal }),
    welfareStatus: (token, signal) => panel("/user/welfare", { token, signal }),
    renew: (refreshToken, signal) => panel("/auth/refresh", { method: "POST", body: { refresh_token: refreshToken }, signal }),
  }
}
