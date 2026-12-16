#!/usr/bin/env node
/**
 * sManga 轻量健康探测与告警（Issue #21）。
 *
 * 每次运行：
 *  1. 请求 OPDS catalogs 的 /api/opds/latest（Basic Auth），记录 HTTP 状态与耗时；
 *  2. 可选检查 Docker 容器状态（running / unhealthy / dead）；
 *  3. 状态非 200、耗时超过阈值或容器异常时发送 webhook / 自定义命令通知；
 *  4. 用状态文件做告警冷却与恢复通知，避免 cron 每分钟刷屏。
 *
 * 零第三方依赖，适合宿主机 cron：
 *   SMANGA_MONITOR_USER=reader SMANGA_MONITOR_PASSWORD='***' \
 *   SMANGA_ALERT_WEBHOOK='https://hooks.example/...' \
 *   node scripts/smanga-health-check.mjs --container=smanga --threshold-ms=500
 *
 * 退出码：0=健康，1=探测/容器异常（已尝试告警），2=参数或运行错误。
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DEFAULT_URL = 'http://127.0.0.1:9797'
const DEFAULT_PROBE = '/api/opds/latest'
const DEFAULT_THRESHOLD_MS = 500
const DEFAULT_TIMEOUT_MS = 10000
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5000
const DEFAULT_COOLDOWN_SECONDS = 300
const DEFAULT_STATE_FILE = '/tmp/smanga-monitor-state.json'
const WEBHOOK_FORMATS = ['generic', 'slack', 'discord', 'feishu', 'dingtalk', 'ntfy']

function redact_url(value) {
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = '***'
      url.password = '***'
    }
    return url.toString()
  } catch {
    return String(value || '')
  }
}

function positive_number(value, fallback, { allowZero = false } = {}) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) return fallback
  return parsed
}

function parse_bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase())
}

function parse_cli(argv, env = process.env) {
  const flags = new Set()
  const values = new Map()
  for (const arg of argv) {
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`)
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
    if (eq === -1) flags.add(key)
    else values.set(key, arg.slice(eq + 1))
  }
  const format = (values.get('webhook-format') || env.SMANGA_ALERT_WEBHOOK_FORMAT || 'generic').toLowerCase()
  if (!WEBHOOK_FORMATS.includes(format)) {
    throw new Error(`--webhook-format 只支持 ${WEBHOOK_FORMATS.join(' / ')}，收到: ${format}`)
  }
  return {
    help: flags.has('help') || flags.has('h'),
    selfTest: flags.has('self-test'),
    json: flags.has('json'),
    noState: flags.has('no-state'),
    url: values.get('url') || env.SMANGA_URL || DEFAULT_URL,
    probe: values.get('probe') || env.SMANGA_MONITOR_PROBE || DEFAULT_PROBE,
    user: values.get('user') ?? env.SMANGA_MONITOR_USER ?? '',
    password: values.get('password') ?? env.SMANGA_MONITOR_PASSWORD ?? '',
    thresholdMs: positive_number(
      values.get('threshold-ms') ?? env.SMANGA_MONITOR_THRESHOLD_MS,
      DEFAULT_THRESHOLD_MS,
      { allowZero: true }
    ),
    timeoutMs: positive_number(
      values.get('timeout-ms') ?? env.SMANGA_MONITOR_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS
    ),
    attempts: Math.max(
      1,
      Math.floor(
        positive_number(values.get('attempts') ?? env.SMANGA_MONITOR_ATTEMPTS, 1)
      )
    ),
    retryDelayMs: positive_number(
      values.get('retry-delay-ms') ?? env.SMANGA_MONITOR_RETRY_DELAY_MS,
      300,
      { allowZero: true }
    ),
    container: values.get('container') ?? env.SMANGA_MONITOR_CONTAINER ?? '',
    webhookUrl: values.get('webhook-url') ?? env.SMANGA_ALERT_WEBHOOK ?? '',
    webhookFormat: format,
    webhookTimeoutMs: positive_number(
      values.get('webhook-timeout-ms') ?? env.SMANGA_ALERT_WEBHOOK_TIMEOUT_MS,
      DEFAULT_WEBHOOK_TIMEOUT_MS
    ),
    alertCommand: values.get('alert-command') ?? env.SMANGA_ALERT_COMMAND ?? '',
    cooldownSeconds: positive_number(
      values.get('cooldown-seconds') ?? env.SMANGA_MONITOR_COOLDOWN_SECONDS,
      DEFAULT_COOLDOWN_SECONDS,
      { allowZero: true }
    ),
    notifyRecovery: !flags.has('no-recovery-notify') &&
      parse_bool(values.get('recovery-notify') ?? env.SMANGA_MONITOR_NOTIFY_RECOVERY, true),
    stateFile: values.get('state-file') ?? env.SMANGA_MONITOR_STATE_FILE ?? DEFAULT_STATE_FILE,
    dockerBin: values.get('docker-bin') ?? env.SMANGA_DOCKER_BIN ?? 'docker',
  }
}

function build_probe_url(base, probe) {
  if (/^https?:\/\//i.test(probe)) return probe
  return String(base).replace(/\/+$/, '') + '/' + String(probe).replace(/^\/+/, '')
}

function basic_auth_header(user, password) {
  if (!user) return ''
  return 'Basic ' + Buffer.from(`${user}:${password ?? ''}`, 'utf8').toString('base64')
}

/** 探测 OPDS 端点，返回结构化结果；不输出任何请求凭据。 */
export async function probe_opds({ url, probe, user, password, timeoutMs }) {
  const startedAt = performance.now()
  const headers = { Accept: 'application/atom+xml,application/xml;q=0.9,*/*;q=0.8' }
  const auth = basic_auth_header(user, password)
  if (auth) headers.Authorization = auth
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(build_probe_url(url, probe), {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'manual',
    })
    const body = await response.arrayBuffer().catch(() => new ArrayBuffer(0))
    const latencyMs = Math.round(performance.now() - startedAt)
    return {
      ok: response.status === 200,
      status: response.status,
      latencyMs,
      bytes: body.byteLength,
      error: '',
    }
  } catch (error) {
    const latencyMs = Math.round(performance.now() - startedAt)
    const aborted = error?.name === 'AbortError'
    return {
      ok: false,
      status: 0,
      latencyMs,
      bytes: 0,
      error: aborted ? `timeout after ${timeoutMs}ms` : (error instanceof Error ? error.message : String(error)),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 解析 docker inspect 的 .State JSON，供真实检查与自检复用。 */
export function interpret_container_state(state) {
  if (!state || typeof state !== 'object') {
    return { ok: false, detail: 'container state missing' }
  }
  const status = String(state.Status || 'unknown')
  if (!state.Running || status !== 'running') {
    return { ok: false, detail: `container=${status}` }
  }
  const health = String(state.Health?.Status || '').toLowerCase()
  if (health === 'unhealthy') return { ok: false, detail: 'container=unhealthy' }
  if (health === 'starting') return { ok: true, detail: 'container=starting' }
  return { ok: true, detail: health ? `container=${health}` : 'container=running' }
}

export async function check_container(container, dockerBin = 'docker') {
  if (!container) return { ok: true, detail: 'container=skipped' }
  try {
    const { stdout } = await execFileAsync(
      dockerBin,
      ['inspect', '--format', '{{json .State}}', container],
      { timeout: 10_000, maxBuffer: 512 * 1024 }
    )
    const state = JSON.parse(String(stdout || '').trim() || 'null')
    return interpret_container_state(state)
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error || 'unknown')
      .replace(/\s+/g, ' ')
      .slice(0, 200)
    return { ok: false, detail: `container inspect failed: ${detail}` }
  }
}

export function format_alert_text(result) {
  const reason =
    result.kind === 'recovery'
      ? '服务已恢复'
      : result.kind === 'container'
        ? `容器异常（${result.detail}）`
        : result.kind === 'status'
          ? `HTTP 状态异常（${result.status}）`
          : result.kind === 'error'
            ? `探测失败（${result.error || 'unknown'}）`
            : `响应超过阈值（${result.latency_ms}ms > ${result.threshold_ms}ms）`
  return `[smanga-monitor] ${reason} | url=${redact_url(result.url)} status=${result.status} latency=${result.latency_ms}ms` +
    (result.container ? ` container=${result.container}` : '')
}

export function webhook_request(format, text, result) {
  if (format === 'slack') {
    return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) }
  }
  if (format === 'discord') {
    return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text }) }
  }
  if (format === 'feishu') {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    }
  }
  if (format === 'dingtalk') {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    }
  }
  if (format === 'ntfy') {
    return {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: 'sManga monitor',
      },
      body: text,
    }
  }
  return {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: result.kind === 'recovery' ? 'sManga 恢复通知' : 'sManga 健康告警',
      text,
      kind: result.kind,
      status: result.status,
      latency_ms: result.latency_ms,
      threshold_ms: result.threshold_ms,
      url: redact_url(result.url),
      container: result.container || undefined,
      error: result.error || undefined,
      timestamp: result.timestamp,
    }),
  }
}

async function send_webhook(opts, text, result) {
  if (!opts.webhookUrl) return { sent: false, error: '' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.webhookTimeoutMs)
  try {
    const req = webhook_request(opts.webhookFormat, text, result)
    const response = await fetch(opts.webhookUrl, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: controller.signal,
    })
    if (!response.ok) {
      return { sent: false, error: `webhook HTTP ${response.status}` }
    }
    return { sent: true, error: '' }
  } catch (error) {
    return {
      sent: false,
      error: error?.name === 'AbortError'
        ? `webhook timeout ${opts.webhookTimeoutMs}ms`
        : `webhook error: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    clearTimeout(timer)
  }
}

async function run_alert_command(opts, text, result) {
  if (!opts.alertCommand) return { sent: false, error: '' }
  try {
    await execFileAsync('/bin/sh', ['-c', opts.alertCommand], {
      timeout: 15_000,
      env: {
        ...process.env,
        SMANGA_ALERT_TITLE: result.kind === 'recovery' ? 'sManga 恢复通知' : 'sManga 健康告警',
        SMANGA_ALERT_TEXT: text,
        SMANGA_ALERT_KIND: result.kind,
        SMANGA_ALERT_STATUS: String(result.status ?? ''),
        SMANGA_ALERT_LATENCY_MS: String(result.latency_ms ?? ''),
        SMANGA_ALERT_URL: redact_url(result.url),
      },
    })
    return { sent: true, error: '' }
  } catch (error) {
    return {
      sent: false,
      error: `alert command failed: ${String(error?.message || error).slice(0, 200)}`,
    }
  }
}

async function read_state(file) {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

async function write_state(file, state) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n')
  await rename(tmp, file)
}

function evaluate_probe(probe, thresholdMs) {
  if (!probe.ok) {
    return {
      kind: probe.status ? 'status' : 'error',
      ok: false,
      detail: probe.error || `HTTP ${probe.status}`,
      status: probe.status,
      latency_ms: probe.latencyMs,
      error: probe.error,
    }
  }
  if (probe.latencyMs > thresholdMs) {
    return {
      kind: 'latency',
      ok: false,
      detail: `${probe.latencyMs}ms > ${thresholdMs}ms`,
      status: probe.status,
      latency_ms: probe.latencyMs,
      error: '',
    }
  }
  return {
    kind: 'ok',
    ok: true,
    detail: 'ok',
    status: probe.status,
    latency_ms: probe.latencyMs,
    error: '',
  }
}

async function run_check(opts, { quiet = false } = {}) {
  const now = new Date().toISOString()
  let probe = null
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    probe = await probe_opds(opts)
    const evaluated = evaluate_probe(probe, opts.thresholdMs)
    if (evaluated.ok) break
    if (attempt < opts.attempts && opts.retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, opts.retryDelayMs))
    }
  }
  const probeResult = evaluate_probe(probe, opts.thresholdMs)
  const containerResult = await check_container(opts.container, opts.dockerBin)

  let result = {
    ok: probeResult.ok && containerResult.ok,
    kind: probeResult.ok ? (containerResult.ok ? 'ok' : 'container') : probeResult.kind,
    detail: probeResult.ok ? containerResult.detail : probeResult.detail,
    status: probeResult.status,
    latency_ms: probeResult.latency_ms,
    threshold_ms: opts.thresholdMs,
    error: probeResult.error,
    container: opts.container || '',
    url: build_probe_url(opts.url, opts.probe),
    timestamp: now,
  }

  const stateEnabled = !opts.noState && !!opts.stateFile
  const state = stateEnabled ? await read_state(opts.stateFile) : {}
  let shouldNotify = false
  let recoveryNotified = false

  if (!result.ok) {
    const lastAlertAt = Number(state.last_alert_at_ms || 0)
    const lastKind = String(state.last_kind || '')
    const cooldownMs = opts.cooldownSeconds * 1000
    const sameProblem = state.unhealthy === true && lastKind === result.kind
    shouldNotify = !sameProblem || Date.now() - lastAlertAt >= cooldownMs
    if (state.unhealthy !== true) shouldNotify = true
  } else if (state.unhealthy === true && opts.notifyRecovery) {
    shouldNotify = true
    recoveryNotified = true
    result = {
      ...result,
      kind: 'recovery',
      detail: 'service recovered',
    }
  }

  let delivery = { sent: false, error: '' }
  if (shouldNotify) {
    const text = format_alert_text(result)
    const webhook = await send_webhook(opts, text, result)
    const command = await run_alert_command(opts, text, result)
    delivery = {
      sent: webhook.sent || command.sent,
      error: [webhook.error, command.error].filter(Boolean).join('; '),
    }
    if (stateEnabled) {
      if (result.ok) {
        await write_state(opts.stateFile, { unhealthy: false, last_recovery_at: now })
      } else {
        await write_state(opts.stateFile, {
          unhealthy: true,
          last_kind: result.kind,
          last_alert_at_ms: Date.now(),
          last_detail: result.detail,
        })
      }
    }
  } else if (stateEnabled && (!result.ok || state.unhealthy === true)) {
    if (!result.ok) {
      // 冷却期内仍更新最后检查时间与详情，便于排查，不覆盖 last_alert_at_ms。
      await write_state(opts.stateFile, {
        ...state,
        unhealthy: true,
        last_detail: result.detail,
        last_checked_at: now,
      })
    } else if (state.unhealthy === true) {
      await write_state(opts.stateFile, { unhealthy: false, last_recovery_at: now })
    }
  }

  const output = { ...result, notified: shouldNotify, recovery_notified: recoveryNotified, delivery }
  if (!quiet) {
    if (output.notified) {
      console.log(format_alert_text(output) + (output.delivery.sent ? ' (notified)' : ' (notification not configured/failed)'))
      if (output.delivery.error) console.error(`[smanga-monitor] delivery error: ${output.delivery.error}`)
    } else if (output.ok) {
      console.log(
        `[smanga-monitor] OK latency=${output.latency_ms}ms status=${output.status}` +
          (opts.container ? ` ${output.detail}` : '')
      )
    } else {
      console.log(
        `[smanga-monitor] UNHEALTHY (cooldown) latency=${output.latency_ms}ms status=${output.status} detail=${output.detail}`
      )
    }
    if (opts.json) console.log(JSON.stringify(output))
  }
  return output
}

function print_help() {
  console.log(`用法: node scripts/smanga-health-check.mjs [options]

  --url=URL                     sManga 地址，默认 $SMANGA_URL 或 http://127.0.0.1:9797
  --probe=PATH                  探测路径，默认 /api/opds/latest
  --user=NAME                    OPDS Basic Auth 用户名（或 $SMANGA_MONITOR_USER）
  --password=PASS               OPDS Basic Auth 密码（或 $SMANGA_MONITOR_PASSWORD）
  --threshold-ms=N              延迟告警阈值，默认 500
  --timeout-ms=N                请求超时，默认 10000
  --attempts=N                  失败/慢速时重试次数（含首次），默认 1
  --retry-delay-ms=N            重试间隔，默认 300
  --container=NAME              可选：同时检查该 Docker 容器 Health/Status
  --webhook-url=URL             告警 webhook（或 $SMANGA_ALERT_WEBHOOK）
  --webhook-format=FORMAT       generic|slack|discord|feishu|dingtalk|ntfy，默认 generic
  --alert-command=CMD           可选：通过 /bin/sh -c 执行自定义通知命令（邮件等）
  --cooldown-seconds=N          同类告警冷却时间，默认 300
  --state-file=PATH             告警状态文件，默认 /tmp/smanga-monitor-state.json
  --no-state                    不读写状态文件
  --no-recovery-notify          恢复时不发通知
  --json                        额外输出 JSON 结果
  --self-test                   离线自检（本地 mock HTTP 服务）
`)
}

function assert_self_test(condition, message) {
  if (!condition) throw new Error(`self-test failed: ${message}`)
}

async function run_self_test() {
  const received = []
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      if (req.headers.authorization) received.push({ kind: 'auth', authorization: req.headers.authorization })
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' })
        res.end('<feed/>')
      }, 5)
    } else if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' })
        res.end('<feed/>')
      }, 80)
    } else if (req.url === '/err') {
      res.writeHead(503)
      res.end('unavailable')
    } else if (req.url === '/webhook') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        received.push({ headers: req.headers, body })
        res.writeHead(204)
        res.end()
      })
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const stateFile = path.join(process.env.TMPDIR || '/tmp', `smanga-monitor-selftest-${process.pid}.json`)
  try {
    const ok = await probe_opds({ url: base, probe: '/ok', user: '', password: '', timeoutMs: 2000 })
    assert_self_test(ok.ok && ok.status === 200, '200 probe')
    const err = await probe_opds({ url: base, probe: '/err', user: '', password: '', timeoutMs: 2000 })
    assert_self_test(!err.ok && err.status === 503, '503 probe')

    const auth = await probe_opds({ url: base, probe: '/ok', user: 'reader', password: 'p@ss', timeoutMs: 2000 })
    assert_self_test(auth.ok, 'auth probe')
    assert_self_test(
      received.some((item) => item.kind === 'auth' && item.authorization === 'Basic ' + Buffer.from('reader:p@ss').toString('base64')),
      'basic auth header'
    )
    received.length = 0

    const healthy = await run_check(
      {
        url: base, probe: '/ok', user: '', password: '', thresholdMs: 50, timeoutMs: 2000,
        attempts: 1, retryDelayMs: 0, container: '', webhookUrl: base + '/webhook',
        webhookFormat: 'slack', webhookTimeoutMs: 2000, alertCommand: '', cooldownSeconds: 60,
        notifyRecovery: true, stateFile, dockerBin: 'docker', noState: false, json: false,
      },
      { quiet: true }
    )
    assert_self_test(healthy.ok && !healthy.notified, 'healthy check no alert')

    const slow = await run_check(
      {
        url: base, probe: '/slow', user: '', password: '', thresholdMs: 20, timeoutMs: 2000,
        attempts: 1, retryDelayMs: 0, container: '', webhookUrl: base + '/webhook',
        webhookFormat: 'slack', webhookTimeoutMs: 2000, alertCommand: '', cooldownSeconds: 60,
        notifyRecovery: true, stateFile, dockerBin: 'docker', noState: false, json: false,
      },
      { quiet: true }
    )
    assert_self_test(!slow.ok && slow.notified && slow.delivery.sent, 'slow alert')
    assert_self_test(received.length === 1, 'webhook captured')
    assert_self_test(received[0].body.includes('响应超过阈值'), 'webhook text')

    const slowAgain = await run_check(
      {
        url: base, probe: '/slow', user: '', password: '', thresholdMs: 20, timeoutMs: 2000,
        attempts: 1, retryDelayMs: 0, container: '', webhookUrl: base + '/webhook',
        webhookFormat: 'slack', webhookTimeoutMs: 2000, alertCommand: '', cooldownSeconds: 60,
        notifyRecovery: true, stateFile, dockerBin: 'docker', noState: false, json: false,
      },
      { quiet: true }
    )
    assert_self_test(!slowAgain.ok && !slowAgain.notified, 'cooldown suppresses repeat alert')

    const recovered = await run_check(
      {
        url: base, probe: '/ok', user: '', password: '', thresholdMs: 50, timeoutMs: 2000,
        attempts: 1, retryDelayMs: 0, container: '', webhookUrl: base + '/webhook',
        webhookFormat: 'feishu', webhookTimeoutMs: 2000, alertCommand: '', cooldownSeconds: 60,
        notifyRecovery: true, stateFile, dockerBin: 'docker', noState: false, json: false,
      },
      { quiet: true }
    )
    assert_self_test(recovered.ok && recovered.notified && recovered.recovery_notified, 'recovery notify')
    assert_self_test(received.length === 2 && received[1].body.includes('"msg_type":"text"'), 'feishu payload structure')
    assert_self_test(interpret_container_state({ Running: true, Status: 'running', Health: { Status: 'healthy' } }).ok, 'container healthy')
    assert_self_test(!interpret_container_state({ Running: false, Status: 'dead' }).ok, 'container dead')
    assert_self_test(!interpret_container_state({ Running: true, Status: 'running', Health: { Status: 'unhealthy' } }).ok, 'container unhealthy')
    assert_self_test(webhook_request('dingtalk', 'x', {}).body.includes('msgtype'), 'dingtalk payload')
    assert_self_test(redact_url('https://user:pass@example.com/x') === 'https://***:***@example.com/x', 'redact url')
    console.log('[smanga-monitor] self-test OK (probe, alert, cooldown, recovery, container states)')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    const { rm } = await import('node:fs/promises')
    await rm(stateFile, { force: true }).catch(() => {})
  }
}

async function main() {
  let opts
  try {
    opts = parse_cli(process.argv.slice(2))
  } catch (error) {
    console.error(`[smanga-monitor] ERROR: ${error.message}`)
    process.exitCode = 2
    return
  }
  if (opts.help) {
    print_help()
    return
  }
  if (opts.selfTest) {
    await run_self_test()
    return
  }
  try {
    const result = await run_check(opts)
    process.exitCode = result.ok ? 0 : 1
  } catch (error) {
    console.error(`[smanga-monitor] ERROR: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
