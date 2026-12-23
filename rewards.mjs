// 星驰API 每日签到、转盘抽奖与开盲盒自动化模块
// 机制：
// 1. 每日签到：GET/POST /api/v1/user/checkin（北京时间次日 00:00 重置）
// 2. 转盘抽奖：GET /api/v1/lottery、POST /api/v1/lottery/draw（本周每消耗 consume_per_ticket 普通余额得 1 次，每周清零，含每日上限 daily_limit；可抽中余额额度或「盲盒次数+1」）
// 3. 开盲盒：GET /api/v1/lottery/blind-box、POST /api/v1/lottery/blind-box/open（消耗转盘获得的盲盒次数，开出普通余额 balance 或专属余额 dedicated，每周清零）

const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const MIDNIGHT_BUFFER_MS = 5_000
const MAX_DRAWS_PER_CYCLE = 20
const MAX_OPENS_PER_CYCLE = 20
const BUSY_RETRY_DELAY_MS = 1_200

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function shanghaiDay(ms = Date.now()) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = shifted.getUTCMonth()
  const d = shifted.getUTCDate()
  const start = Date.UTC(y, m, d) - SHANGHAI_OFFSET_MS
  const pad = v => String(v).padStart(2, "0")
  return {
    date: `${y}-${pad(m + 1)}-${pad(d)}`,
    start,
    resetsAt: start + DAY_MS,
  }
}

export function formatAmount(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return "0"
  return Number(n.toFixed(2)).toString()
}

export function remainingLotteryDraws(lottery) {
  if (!lottery || lottery.enabled !== true) return 0
  const tickets = Math.max(0, Math.floor(Number(lottery.available_tickets ?? 0)))
  if (tickets <= 0) return 0
  const dailyLimit = Math.max(0, Math.floor(Number(lottery.daily_limit ?? 0)))
  if (dailyLimit > 0) {
    const usedToday = Math.max(0, Math.floor(Number(lottery.draws_today ?? 0)))
    const remToday = Number.isFinite(Number(lottery.remaining_today))
      ? Math.max(0, Math.floor(Number(lottery.remaining_today)))
      : Math.max(0, dailyLimit - usedToday)
    return Math.min(tickets, remToday)
  }
  return tickets
}

export function remainingBlindBoxes(blindBox, lottery) {
  if (blindBox && blindBox.enabled === false) return 0
  const fromBox = Number(blindBox?.available)
  if (Number.isFinite(fromBox) && fromBox >= 0) return Math.floor(fromBox)
  const fromLottery = Number(lottery?.available_blind_boxes)
  if (Number.isFinite(fromLottery) && fromLottery >= 0) return Math.floor(fromLottery)
  return 0
}

export function shouldAdvanceRewardsOnUsage({
  checkinInfo,
  lotteryInfo,
  blindBoxInfo,
  autoCheckin = true,
  autoLottery = true,
  autoBlindBox = true,
}) {
  if (autoCheckin && checkinInfo?.enabled === true && checkinInfo.claimed_today === false) return true
  if (autoLottery && remainingLotteryDraws(lotteryInfo) > 0) return true
  if (autoBlindBox && remainingBlindBoxes(blindBoxInfo, lotteryInfo) > 0) return true
  return false
}

export async function runCheckinStep({ api, token, signal }) {
  const status = await api.checkinStatus(token, signal)
  if (!status || status.enabled !== true) {
    return { status: "disabled", amount: 0, info: status }
  }
  if (status.claimed_today === true) {
    return { status: "already", amount: 0, info: status }
  }
  try {
    const res = await api.checkinClaim(token, signal)
    const gained = Math.max(0, Number(res?.amount ?? 0))
    return {
      status: "claimed",
      amount: gained,
      info: res?.status ?? { ...status, claimed_today: true },
    }
  } catch (error) {
    if (String(error?.code ?? "").toUpperCase() === "CHECKIN_ALREADY_CLAIMED") {
      const fresh = await api.checkinStatus(token, signal).catch(() => ({ ...status, claimed_today: true }))
      return { status: "already", amount: 0, info: fresh }
    }
    throw error
  }
}

export async function runLotteryStep({ api, token, signal, maxDraws = MAX_DRAWS_PER_CYCLE, busyDelayMs = BUSY_RETRY_DELAY_MS }) {
  let info = await api.lotteryStatus(token, signal)
  const summary = {
    enabled: info?.enabled === true,
    draws: 0,
    balanceWon: 0,
    blindBoxesWon: 0,
    misses: 0,
    hitDailyLimit: false,
    info,
  }
  if (!summary.enabled) return summary

  let budget = Math.min(remainingLotteryDraws(info), maxDraws)
  let busyRetries = 0
  while (budget > 0) {
    try {
      const res = await api.lotteryDraw(token, signal)
      summary.draws += 1
      busyRetries = 0
      if (res?.prize_kind === "blind_box") {
        summary.blindBoxesWon += 1
      } else {
        const amt = Math.max(0, Number(res?.prize_amount ?? 0))
        if (amt > 0) summary.balanceWon += amt
        else summary.misses += 1
      }
      info = {
        ...info,
        ...(res?.available_tickets !== undefined ? { available_tickets: res.available_tickets } : {}),
        ...(res?.available_blind_boxes !== undefined ? { available_blind_boxes: res.available_blind_boxes } : {}),
        ...(res?.draws_today !== undefined ? { draws_today: res.draws_today } : {}),
        ...(res?.remaining_today !== undefined ? { remaining_today: res.remaining_today } : {}),
      }
      const nextRem = remainingLotteryDraws(info)
      budget = Math.min(nextRem, maxDraws - summary.draws)
    } catch (error) {
      const reason = String(error?.code ?? "").toUpperCase()
      if (reason === "LOTTERY_NO_TICKET") break
      if (reason === "LOTTERY_DAILY_LIMIT") {
        summary.hitDailyLimit = true
        break
      }
      if (reason === "LOTTERY_BUSY" && busyRetries < 2) {
        busyRetries += 1
        await sleep(busyDelayMs)
        continue
      }
      throw error
    }
  }

  summary.info = await api.lotteryStatus(token, signal).catch(() => info)
  return summary
}

export async function runBlindBoxStep({ api, token, signal, maxOpens = MAX_OPENS_PER_CYCLE, busyDelayMs = BUSY_RETRY_DELAY_MS }) {
  let info = await api.blindBoxStatus(token, signal)
  const summary = {
    enabled: info?.enabled === true,
    opens: 0,
    balanceWon: 0,
    dedicatedWon: 0,
    info,
  }
  if (!summary.enabled) return summary

  let budget = Math.min(remainingBlindBoxes(info), maxOpens)
  let busyRetries = 0
  while (budget > 0) {
    try {
      const res = await api.blindBoxOpen(token, signal)
      summary.opens += 1
      busyRetries = 0
      const amt = Math.max(0, Number(res?.prize_amount ?? 0))
      if (res?.prize_kind === "dedicated") summary.dedicatedWon += amt
      else summary.balanceWon += amt
      info = {
        ...info,
        ...(res?.available !== undefined ? { available: res.available } : {}),
        used: Number(info?.used ?? 0) + 1,
      }
      budget = Math.min(remainingBlindBoxes(info), maxOpens - summary.opens)
    } catch (error) {
      const reason = String(error?.code ?? "").toUpperCase()
      if (reason === "BLIND_BOX_NO_CHANCE") break
      if (reason === "LOTTERY_BUSY" && busyRetries < 2) {
        busyRetries += 1
        await sleep(busyDelayMs)
        continue
      }
      throw error
    }
  }

  summary.info = await api.blindBoxStatus(token, signal).catch(() => info)
  return summary
}

export async function runAllRewards({
  api,
  token,
  autoCheckin = true,
  autoLottery = true,
  autoBlindBox = true,
  nowMs = Date.now(),
  busyDelayMs = BUSY_RETRY_DELAY_MS,
  signal,
}) {
  let checkinRes = null
  let checkinErr = null
  if (autoCheckin) {
    try {
      checkinRes = await runCheckinStep({ api, token, signal })
    } catch (error) {
      checkinErr = error
    }
  }

  let lotteryRes = null
  let lotteryErr = null
  if (autoLottery) {
    try {
      lotteryRes = await runLotteryStep({ api, token, signal, busyDelayMs })
    } catch (error) {
      lotteryErr = error
    }
  }

  let blindBoxRes = null
  let blindBoxErr = null
  if (autoBlindBox) {
    try {
      blindBoxRes = await runBlindBoxStep({ api, token, signal, busyDelayMs })
    } catch (error) {
      blindBoxErr = error
    }
  }

  const totalBalanceCredit = Number((
    Number(checkinRes?.amount ?? 0) +
    Number(lotteryRes?.balanceWon ?? 0) +
    Number(blindBoxRes?.balanceWon ?? 0)
  ).toFixed(4))
  const totalDedicatedCredit = Number(Number(blindBoxRes?.dedicatedWon ?? 0).toFixed(4))

  const notes = []
  if (checkinErr) {
    notes.push(`签到失败（${checkinErr.message}）`)
  } else if (checkinRes?.status === "claimed") {
    notes.push(`签到 +$${formatAmount(checkinRes.amount)}`)
  } else if (checkinRes?.status === "already") {
    notes.push("今日已签到")
  }

  if (lotteryErr) {
    notes.push(`转盘失败（${lotteryErr.message}）`)
  } else if (lotteryRes?.draws > 0) {
    const wonBits = []
    if (lotteryRes.balanceWon > 0) wonBits.push(`+$${formatAmount(lotteryRes.balanceWon)}`)
    if (lotteryRes.blindBoxesWon > 0) wonBits.push(`盲盒×${lotteryRes.blindBoxesWon}`)
    if (!wonBits.length) wonBits.push("未中奖")
    notes.push(`转盘 ${lotteryRes.draws} 次（${wonBits.join(" · ")}）`)
  } else if (lotteryRes?.enabled && lotteryRes?.hitDailyLimit) {
    notes.push("转盘今日已达上限")
  }

  if (blindBoxErr) {
    notes.push(`盲盒失败（${blindBoxErr.message}）`)
  } else if (blindBoxRes?.opens > 0) {
    const boxBits = []
    if (blindBoxRes.balanceWon > 0) boxBits.push(`余额 +$${formatAmount(blindBoxRes.balanceWon)}`)
    if (blindBoxRes.dedicatedWon > 0) boxBits.push(`专属 +$${formatAmount(blindBoxRes.dedicatedWon)}`)
    notes.push(`盲盒 ${blindBoxRes.opens} 个（${boxBits.join(" · ") || "已开启"}）`)
  }

  const claimedAnything =
    checkinRes?.status === "claimed" ||
    (lotteryRes?.draws ?? 0) > 0 ||
    (blindBoxRes?.opens ?? 0) > 0
  const allFailed = Boolean(checkinErr) && !claimedAnything

  const until = shanghaiDay(nowMs).resetsAt + MIDNIGHT_BUFFER_MS

  return {
    outcome: allFailed ? "failed" : claimedAnything ? "claimed" : "done",
    credit: totalBalanceCredit,
    dedicatedCredit: totalDedicatedCredit,
    until: allFailed ? nowMs + 10 * 60_000 : until,
    message: notes.join(" · ") || "今日签到、转盘与盲盒均已完成检查",
    checkin: checkinRes,
    lottery: lotteryRes,
    blindBox: blindBoxRes,
  }
}

export function buildRewardWindows({
  checkinInfo,
  lotteryInfo,
  blindBoxInfo,
  dedicatedInfo,
  welfareInfo,
}) {
  const windows = []

  if (dedicatedInfo?.enabled || Number(dedicatedInfo?.balance) > 0) {
    const dedicatedBal = Number(dedicatedInfo?.balance ?? 0)
    const groupsText = Array.isArray(dedicatedInfo?.spend_groups) && dedicatedInfo.spend_groups.length
      ? ` · ${dedicatedInfo.spend_groups.join("/")}`
      : ""
    const resetMs = dedicatedInfo?.week_end ? Date.parse(dedicatedInfo.week_end) : NaN
    windows.push({
      name: "专属余额",
      balance: dedicatedBal,
      unit: "USD",
      ...(groupsText ? { display: `$${formatAmount(dedicatedBal)}${groupsText}` } : {}),
      ...(Number.isFinite(resetMs) && resetMs > Date.now() ? { resetsAt: resetMs } : {}),
      aside: true,
    })
  }

  if (checkinInfo?.enabled) {
    const claimed = checkinInfo.claimed_today === true
    const totalCount = Number(checkinInfo.total_count ?? checkinInfo.checkin_count ?? 0)
    const amt = Number(checkinInfo.amount ?? checkinInfo.today_amount ?? 0)
    const suffix = totalCount > 0 ? ` · 累计 ${totalCount} 次` : ""
    windows.push({
      name: "每日签到",
      display: claimed
        ? `今日已签到${amt > 0 ? ` (+$${formatAmount(amt)})` : ""}${suffix}`
        : `今日待签到${amt > 0 ? ` (+$${formatAmount(amt)})` : ""}`,
      aside: true,
    })
  }

  if (lotteryInfo?.enabled || blindBoxInfo?.enabled) {
    const tickets = Math.max(0, Math.floor(Number(lotteryInfo?.available_tickets ?? 0)))
    const boxes = remainingBlindBoxes(blindBoxInfo, lotteryInfo)
    const per = Number(lotteryInfo?.consume_per_ticket ?? 0)
    const toward = Number(lotteryInfo?.consumed_toward_next ?? 0)
    const parts = [`转盘 ${tickets} 次`, `盲盒 ${boxes} 个`]
    if (per > 0) {
      const need = Math.max(0, per - toward)
      parts.push(`再耗 $${formatAmount(need)} 得 1 次`)
    }
    const dailyLimit = Math.max(0, Math.floor(Number(lotteryInfo?.daily_limit ?? 0)))
    if (dailyLimit > 0) {
      parts.push(`今日 ${Math.floor(Number(lotteryInfo?.draws_today ?? 0))}/${dailyLimit}`)
    }
    const resetMs = lotteryInfo?.reset_at ? Date.parse(lotteryInfo.reset_at) : NaN
    windows.push({
      name: "转盘与盲盒",
      display: parts.join(" · "),
      ...(Number.isFinite(resetMs) && resetMs > Date.now() ? { resetsAt: resetMs } : {}),
      aside: true,
    })
  }

  if (welfareInfo?.rebate?.enabled) {
    const spent = Number(welfareInfo.rebate.spent ?? 0)
    const rebated = Number(welfareInfo.rebate.rebated ?? 0)
    const nextSpend = Number(welfareInfo.rebate.next_spend ?? 0)
    const parts = [`今日消耗 $${formatAmount(spent)}`, `已返 +$${formatAmount(rebated)}`]
    if (nextSpend > spent) {
      parts.push(`再耗 $${formatAmount(nextSpend - spent)} 跨档`)
    }
    windows.push({
      name: "阶梯返利",
      display: parts.join(" · "),
      aside: true,
    })
  }

  return windows
}
