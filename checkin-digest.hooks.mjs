// magpie-checkin-digest: 每天北京时间 09:10 读取 magpie 内置签到的
// plugin-checkin.json，汇总已安装插件的签到结果，通过 Server酱 推送。
//
// 作为 magpie 网关钩子插件加载（package.json 的 magpie.hooks）：模块被宿主
// import 时启动定时器，只导出 onSignIn 以满足钩子加载器的要求，请求路径上
// 不做任何事。状态（最后一次发送日期、当日重试次数）存在 magpie 配置目录的
// checkin-digest-state.json，宿主重载后不会重复发送，重试计数也不会因重启归零；
// 若当天 09:10 已过但还没发过（例如宿主机当时不在线），加载后会补发一次。
//
// 选项（可选，magpie plugin options <插件路径> '{"sendKey":"...","time":"HH:MM"}'）：
//   sendKey: Server酱 SendKey（SCT... 走 sctapi.ftqq.com；sctp... 走 sctp 主机）；
//            未配置时只记录当天状态、跳过推送
//   time:    每日发送时间，北京时间，默认 09:10
//   channel: 可选，Server酱通道编号

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SEND_KEY = ""
const DEFAULT_TIME = "09:10"
const TZ_MS = 8 * 3600 * 1000
const DAY_MS = 24 * 3600 * 1000
const RETRY_DELAY_MS = 10 * 60 * 1000
const MAX_RETRIES = 6
const MARKERS = ["usage.jsonl", "quotas.json", "providers.json", "plugins.json"]

const PROVIDER_NAMES = {
  workbuddy: "WorkBuddy",
  "workbuddy-ai": "WorkBuddy AI",
  dumate: "百度搭子 DuMate",
  meoo: "Meoo",
  raccoon: "商汤小浣熊",
  joycode: "JoyCode",
  zcode: "ZCode",
  coarena: "Coarena",
  webai2api: "WebAI2API",
}
const PROVIDER_ORDER = ["workbuddy", "workbuddy-ai", "dumate", "meoo", "raccoon"]

const OK_OUTCOMES = new Set(["claimed", "done", "ok", "success", "checked", "signed"])
const WARN_OUTCOMES = new Set(["captcha", "ineligible", "pending", "manual", "need_action", "rate_limited"])
const FAIL_OUTCOMES = new Set(["error", "failed", "fail"])
const IDLE_OUTCOMES = new Set(["inactive", "skipped", "disabled"])

function log(...args) {
  try {
    console.log("[checkin-digest]", ...args)
  } catch {}
}

function configDir() {
  const test = process.env.MAGPIE_CONFIG_DIR
  if (test) return join(test, "magpie")
  let dir = HERE
  for (let i = 0; i < 32; i++) {
    if (MARKERS.some((m) => existsSync(join(dir, m)))) return dir
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg && isAbsolute(xdg) ? join(xdg, "magpie") : join(homedir(), ".config", "magpie")
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return fallback
  }
}

function readOptions() {
  const base = { sendKey: DEFAULT_SEND_KEY, time: DEFAULT_TIME, channel: "" }
  try {
    const data = readJson(join(configDir(), "plugins.json"))
    const list = Array.isArray(data?.plugins) ? data.plugins : []
    const entry = list.find(
      (p) =>
        p &&
        typeof p.spec === "string" &&
        (p.spec === HERE || p.spec.replace(/[\\/]+$/, "") === HERE || p.spec.endsWith("/magpie-checkin-digest")),
    )
    const o = entry?.options && typeof entry.options === "object" ? entry.options : {}
    const sendKey = String(o.sendKey ?? o.key ?? "").trim() || base.sendKey
    const rawTime = String(o.time ?? "").trim()
    const time = /^([01]?\d|2[0-3]):[0-5]\d$/.test(rawTime) ? rawTime : base.time
    const channel =
      o.channel !== undefined && o.channel !== null && String(o.channel).trim() !== ""
        ? String(o.channel).trim()
        : ""
    return { sendKey, time, channel }
  } catch {
    return base
  }
}

function parseTime(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? "").trim())
  if (!m) return { hh: 9, mm: 10 }
  const hh = Number(m[1])
  const mm = Number(m[2])
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 ? { hh, mm } : { hh: 9, mm: 10 }
}

function pad(n) {
  return String(n).padStart(2, "0")
}

function dayKey(ms) {
  const b = new Date(ms + TZ_MS)
  return `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())}`
}

function targetAt(ms, hh, mm) {
  const b = new Date(ms + TZ_MS)
  return Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate(), hh, mm, 0, 0) - TZ_MS
}

function statePath() {
  return join(configDir(), "checkin-digest-state.json")
}

let state = { lastSentDay: "", lastSentAt: "", retryDay: "", retries: 0 }
{
  const saved = readJson(statePath())
  if (saved && typeof saved === "object") {
    state = {
      lastSentDay: typeof saved.lastSentDay === "string" ? saved.lastSentDay : "",
      lastSentAt: typeof saved.lastSentAt === "string" ? saved.lastSentAt : "",
      retryDay: typeof saved.retryDay === "string" ? saved.retryDay : "",
      retries: Number.isInteger(saved.retries) && saved.retries > 0 ? saved.retries : 0,
    }
  }
}

function retriesFor(today) {
  return state.retryDay === today ? state.retries : 0
}

function saveState() {
  try {
    mkdirSync(configDir(), { recursive: true })
    const tmp = statePath() + ".tmp"
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
    renameSync(tmp, statePath())
  } catch (e) {
    log("保存状态失败：", e?.message || e)
  }
}

function shorten(text, max = 30) {
  const s = String(text ?? "")
  if (s.length <= max) return s
  return `${s.slice(0, max - 12)}…${s.slice(-8)}`
}

function describe(rec) {
  const o = String(rec?.outcome ?? "").toLowerCase()
  let icon = "ℹ️"
  let cat = "other"
  if (OK_OUTCOMES.has(o)) {
    icon = "✅"
    cat = "ok"
  } else if (WARN_OUTCOMES.has(o)) {
    icon = "⚠️"
    cat = "warn"
  } else if (FAIL_OUTCOMES.has(o)) {
    icon = "❌"
    cat = "fail"
  } else if (IDLE_OUTCOMES.has(o)) {
    icon = "⚪"
    cat = "idle"
  }
  let text = rec?.msg ? String(rec.msg) : ""
  if (!text && rec?.credit !== undefined && rec?.credit !== null) {
    text = `签到成功 +${rec.credit}${rec.streak ? `（连续 ${rec.streak} 天）` : ""}`
  }
  if (!text) text = rec?.outcome ? String(rec.outcome) : cat === "ok" ? "已完成" : "未知状态"
  return { icon, cat, text }
}

function accountLabel(provider, home, loginByHome, quotas) {
  const login = loginByHome.get(home)
  if (login?.user) {
    const q = quotas && typeof quotas === "object" ? quotas[`${provider}/${login.user}`] : null
    const nice = q?.quota?.user || login.user
    return shorten(nice)
  }
  if (home === provider) return "默认账号"
  if (home.startsWith(provider + "#")) return `#${home.slice(provider.length + 1)}`
  return shorten(home)
}

function buildDigest(nowMs) {
  const base = configDir()
  const today = dayKey(nowMs)
  const checkinRaw = readJson(join(base, "plugin-checkin.json"), {})
  const checkin = checkinRaw && typeof checkinRaw === "object" ? checkinRaw : {}
  const loginsRaw = readJson(join(base, "logins.json"), [])
  const logins = Array.isArray(loginsRaw) ? loginsRaw : []
  const quotasRaw = readJson(join(base, "quotas.json"), {})
  const quotas = quotasRaw && typeof quotasRaw === "object" ? quotasRaw : {}
  const loaded = readJson(join(base, "plugin-loaded.json"), {})

  const installed = new Set()
  for (const p of Array.isArray(loaded?.plugins) ? loaded.plugins : []) {
    for (const id of Array.isArray(p?.provides) ? p.provides : []) installed.add(String(id))
  }
  const loginByHome = new Map()
  for (const l of logins) {
    if (!l || typeof l.agent !== "string" || !l.agent.startsWith("plugin:")) continue
    const provider = l.agent.slice("plugin:".length)
    installed.add(provider)
    if (typeof l.home === "string") loginByHome.set(l.home, l)
  }
  const filterInstalled = installed.size > 0

  const groups = new Map()
  for (const [key, rec] of Object.entries(checkin)) {
    if (!rec || typeof rec !== "object") continue
    const i = key.indexOf("|")
    if (i < 0) continue
    const provider = key.slice(0, i)
    const home = key.slice(i + 1)
    if (filterInstalled && !installed.has(provider) && !loginByHome.has(home)) continue
    if (rec.day !== today && !loginByHome.has(home)) continue
    if (!groups.has(provider)) groups.set(provider, [])
    groups.get(provider).push({ home, rec })
  }

  const orderOf = (p) => {
    const i = PROVIDER_ORDER.indexOf(p)
    return i < 0 ? 999 : i
  }
  const providers = [...groups.keys()].sort((a, b) => orderOf(a) - orderOf(b) || a.localeCompare(b))

  const counts = { ok: 0, warn: 0, fail: 0, idle: 0, other: 0, missing: 0 }
  const lines = ["## magpie 每日签到汇总", "", `**日期**：${today}（北京时间）`]

  for (const provider of providers) {
    const items = groups.get(provider).slice().sort((a, b) => a.home.localeCompare(b.home))
    lines.push("", `**${PROVIDER_NAMES[provider] || provider}**`)
    for (const { home, rec } of items) {
      const d = describe(rec)
      const label = accountLabel(provider, home, loginByHome, quotas)
      if (rec.day && rec.day !== today) {
        counts.missing++
        lines.push(`- ${label}：⏳ 今日无记录（上次 ${String(rec.day).slice(5)}：${d.icon} ${d.text}）`)
      } else {
        counts[d.cat]++
        lines.push(`- ${label}：${d.icon} ${d.text}`)
      }
    }
  }

  const total = counts.ok + counts.warn + counts.fail + counts.idle + counts.other + counts.missing
  if (!total) lines.push("", "今日暂无可显示的签到记录。")
  lines.push(
    "",
    "---",
    `共 ${total} 个账号：✅ 成功 ${counts.ok} · ⚠️ 需处理 ${counts.warn} · ❌ 失败 ${counts.fail} · ⚪ 未参与 ${counts.idle} · ⏳ 未记录 ${counts.missing}${
      counts.other ? ` · ℹ️ 其他 ${counts.other}` : ""
    }`,
  )

  const titleParts = [`【magpie】签到日报 ${today.slice(5)}`]
  if (total) titleParts.push(`成功 ${counts.ok}/${total}`)
  return { title: titleParts.join(" · "), body: lines.join("\n"), total, counts }
}

function endpointOf(key) {
  const k = String(key ?? "").trim()
  const m = /^sctp(\d+)t/.exec(k)
  if (m) return `https://${m[1]}.push.ft07.com/send/${encodeURIComponent(k)}.send`
  return `https://sctapi.ftqq.com/${encodeURIComponent(k)}.send`
}

async function pushServerChan(opts, title, desp) {
  const form = new URLSearchParams()
  form.set("title", [...title].slice(0, 32).join(""))
  form.set("desp", String(desp ?? ""))
  if (opts.channel) form.set("channel", opts.channel)
  const res = await fetch(endpointOf(opts.sendKey), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let j
  try {
    j = JSON.parse(text)
  } catch {
    throw new Error(`Server酱 HTTP ${res.status}：${text.slice(0, 120)}`)
  }
  if (j.code !== 0) throw new Error(`Server酱 code ${j.code}：${j.message || j.msg || text.slice(0, 120)}`)
  return j
}

let timer = null
let sending = false

function arm(delayMs) {
  if (timer) clearTimeout(timer)
  const delay = Math.max(500, Math.min(delayMs, 2 ** 31 - 1))
  timer = setTimeout(() => {
    timer = null
    tick().catch((e) => {
      log("定时任务异常：", e?.stack || e)
      arm(60_000)
    })
  }, delay)
}

async function tick() {
  const opts = readOptions()
  const { hh, mm } = parseTime(opts.time)
  const now = Date.now()
  const today = dayKey(now)
  const target = targetAt(now, hh, mm)

  if (now >= target && state.lastSentDay !== today && retriesFor(today) < MAX_RETRIES) {
    if (sending) {
      arm(60_000)
      return
    }
    sending = true
    let done = false
    let failed = false
    try {
      if (!opts.sendKey) {
        log(`未配置 sendKey，跳过 ${today} 的签到日报推送`)
        state = { lastSentDay: today, lastSentAt: new Date().toISOString(), retryDay: "", retries: 0 }
        saveState()
        done = true
      } else {
        const digest = buildDigest(now)
        log(`开始发送 ${today} 签到日报：${digest.title}`)
        const res = await pushServerChan(opts, digest.title, digest.body)
        state = { lastSentDay: today, lastSentAt: new Date().toISOString(), retryDay: "", retries: 0 }
        saveState()
        done = true
        log(`发送成功 ${today}，Server酱 code=${res.code ?? 0}`)
      }
    } catch (e) {
      const retries = retriesFor(today) + 1
      log(`发送失败（第 ${retries} 次）：${e?.message || e}`)
      state = {
        ...state,
        retryDay: today,
        retries,
      }
      saveState()
      if (retries >= MAX_RETRIES) {
        log("今日重试次数已用完，明天再试")
        done = true
      } else {
        failed = true
      }
    } finally {
      sending = false
    }
    if (failed) {
      arm(RETRY_DELAY_MS)
      return
    }
  }

  const now2 = Date.now()
  const today2 = dayKey(now2)
  const target2 = targetAt(now2, hh, mm)
  let nextAt
  if (now2 < target2) nextAt = target2
  else if (state.lastSentDay === today2) nextAt = target2 + DAY_MS
  else if (retriesFor(today2) >= MAX_RETRIES) nextAt = target2 + DAY_MS
  else nextAt = now2 + 5000
  const delay = nextAt - now2
  log(`下次发送：${new Date(nextAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（${Math.round(delay / 1000)} 秒后）`)
  arm(delay)
}

function start() {
  const opts = readOptions()
  const { hh, mm } = parseTime(opts.time)
  const now = Date.now()
  const today = dayKey(now)
  const target = targetAt(now, hh, mm)
  const used = retriesFor(today)
  if (now < target) {
    log(`已加载，今日 ${opts.time} 发送（约 ${Math.round((target - now) / 60000)} 分钟后）`)
    arm(target - now)
  } else if (state.lastSentDay !== today && used >= MAX_RETRIES) {
    const nextAt = target + DAY_MS
    log(`已加载，今日重试 ${used} 次均失败，明天 ${opts.time} 再发`)
    arm(nextAt - now)
  } else if (state.lastSentDay !== today) {
    log(`已加载，今日 ${opts.time} 已过且未发送，5 秒后补发`)
    arm(5000)
  } else {
    const nextAt = target + DAY_MS
    log(`已加载，今日已发送（${state.lastSentAt || state.lastSentDay}），明天 ${opts.time} 再发`)
    arm(nextAt - now)
  }
}

try {
  start()
} catch (e) {
  log("启动失败：", e?.stack || e)
}

export async function onSignIn() {}
