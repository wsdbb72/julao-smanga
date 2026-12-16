#!/usr/bin/env node
/**
 * CI 自检：用假 docker 命令验证 scripts/upgrade-docker-fork.sh 的 Dead 容器清理与重试逻辑。
 * 不需要 Docker daemon，纯本地临时目录。
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

function assert(condition, message) {
  if (!condition) throw new Error(`upgrade script CI failed: ${message}`)
}

const dir = await mkdtemp(path.join(tmpdir(), 'smanga-upgrade-ci-'))
try {
  const binDir = path.join(dir, 'bin')
  const stateDir = path.join(dir, 'state')
  await mkdir(binDir, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  const composeFile = path.join(dir, 'docker-compose.yml')
  await writeFile(composeFile, 'services:\n  speedtest:\n    image: old/image:latest\n')
  const dockerLog = path.join(stateDir, 'docker.log')
  await writeFile(dockerLog, '')

  const fakeDocker = `#!/usr/bin/env bash
set -euo pipefail
STATE_DIR="\${MOCK_STATE_DIR:?}"
LOG="\${MOCK_DOCKER_LOG:?}"
printf '%s\\n' "$*" >> "$LOG"
state_exists() { [ -f "$STATE_DIR/$1" ]; }

capture_override() {
  local f
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-f" ] && [ "$#" -ge 2 ]; then
      case "$2" in
        *smanga-compose-image*) cp "$2" "$STATE_DIR/override.yml" ;;
      esac
      shift 2
      continue
    fi
    shift
  done
}

if [ "\${1:-}" = "compose" ]; then
  shift
  sub=""
  for arg in "$@"; do
    case "$arg" in
      version|ps|pull|up) sub="$arg"; break ;;
    esac
  done
  case "$sub" in
    version) echo "Docker Compose version v2.mock" ;;
    ps)
      case " $* " in
        *" -q "*)
          if state_exists up_done; then echo "cid-new"
          elif ! state_exists dead_removed; then echo "cid-dead"
          fi
          ;;
        *) echo "NAME STATUS"; echo "mock running" ;;
      esac
      ;;
    pull) echo "mock pull ok" ;;
    up)
      capture_override "$@"
      if [ "\${MOCK_FAIL_UP_ONCE:-0}" = "1" ] && ! state_exists up_failed_once; then
        touch "$STATE_DIR/up_failed_once"
        echo "simulated compose up failure" >&2
        exit 1
      fi
      touch "$STATE_DIR/up_done"
      echo "mock up ok"
      ;;
    *) echo "unexpected compose command: $*" >&2; exit 1 ;;
  esac
  exit 0
fi

case "\${1:-}" in
  inspect)
    fmt="$3"; cid="$4"
    case "$fmt" in
      '{{.State.Status}}')
        if [ "$cid" = "cid-dead" ]; then echo dead; else echo running; fi
        ;;
      '{{.Name}}')
        if [ "$cid" = "cid-dead" ]; then echo /mock-dead; else echo /mock-new; fi
        ;;
      '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
        if [ "$cid" = "cid-dead" ]; then echo "dead|none"; else echo "running|healthy"; fi
        ;;
      *) echo unknown-format >&2; exit 1 ;;
    esac
    ;;
  rm)
    shift
    cid="\${1:-}"; [ "$cid" = "-f" ] && cid="\${2:-}"
    if [ "$cid" = "cid-dead" ]; then touch "$STATE_DIR/dead_removed"; exit 0; fi
    echo "unexpected rm target: $cid" >&2; exit 1
    ;;
  logs) echo "mock logs for \${3:-}" ;;
  *) echo "unexpected docker command: $*" >&2; exit 1 ;;
esac
`
  const dockerPath = path.join(binDir, 'docker')
  await writeFile(dockerPath, fakeDocker)
  await chmod(dockerPath, 0o755)

  const scriptPath = path.resolve('scripts/upgrade-docker-fork.sh')
  const envBase = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    MOCK_STATE_DIR: stateDir,
    MOCK_DOCKER_LOG: dockerLog,
  }

  const first = spawnSync(
    'bash',
    [
      scriptPath,
      `--compose-file=${composeFile}`,
      '--service=speedtest',
      '--image=wsdbb72/julao-smanga:test',
      '--wait-seconds=10',
    ],
    { env: envBase, encoding: 'utf8', timeout: 20_000 }
  )
  assert(first.status === 0, `first run failed (status=${first.status}): ${first.stderr}`)
  const log1 = await readFile(dockerLog, 'utf8')
  assert(log1.includes('rm -f cid-dead'), 'dead container was not removed')
  assert(log1.includes('pull speedtest'), 'compose pull not invoked')
  assert(log1.includes('up -d speedtest'), 'compose up not invoked')
  assert(first.stdout.includes('OK: service=speedtest'), 'missing success summary')
  const override = await readFile(path.join(stateDir, 'override.yml'), 'utf8')
  assert(override.includes('image: "wsdbb72/julao-smanga:test"'), 'image override not applied')
  assert(!override.includes('TODO'), 'unexpected override content')

  // 第二次：模拟第一次 compose up 失败，脚本应重试并成功。
  await rm(path.join(stateDir, 'up_done'), { force: true })
  await writeFile(dockerLog, '')
  const second = spawnSync(
    'bash',
    [scriptPath, `--compose-file=${composeFile}`, '--service=speedtest', '--wait-seconds=10', '--skip-pull'],
    { env: { ...envBase, MOCK_FAIL_UP_ONCE: '1' }, encoding: 'utf8', timeout: 20_000 }
  )
  assert(second.status === 0, `retry run failed (status=${second.status}): ${second.stderr}`)
  const log2 = await readFile(dockerLog, 'utf8')
  const upCalls = log2.split('\n').filter((line) => line.includes('up -d speedtest')).length
  assert(upCalls === 2, `expected 2 compose up attempts, got ${upCalls}`)
  assert(second.stdout.includes('OK: service=speedtest'), 'missing retry success summary')

  console.log('[upgrade-script-ci] Dead 容器清理、image override、compose up 失败重试 OK')
} finally {
  await rm(dir, { recursive: true, force: true })
}
