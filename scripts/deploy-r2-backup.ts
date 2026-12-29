#!/usr/bin/env bun

/**
 * Installs the t-oracle /backup to Cloudflare R2 service.
 *
 * Usage:
 *   bun run scripts/deploy-r2-backup.ts [ssh-target]
 *
 * The script prompts for an R2 access key ID and secret, validates the
 * target's rclone configuration, and never prints the secret values.
 */

import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { styleText } from 'node:util'

const target = process.argv[2] || 't-oracle'
const bucket = process.env.R2_BUCKET || 't-oracle-backups'
const accountId = process.env.R2_ACCOUNT_ID

if (!accountId) {
  console.error('R2_ACCOUNT_ID is required')
  process.exit(1)
}

async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error('Secret prompts require a TTY')
  process.stdout.write(`${label}: `)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  let value = ''
  return await new Promise<string>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 3) {
          cleanup()
          reject(new Error('Cancelled'))
          return
        }
        if (byte === 13 || byte === 10) {
          cleanup()
          process.stdout.write('\n')
          resolve(value.trim())
          return
        }
        if (byte === 127 || byte === 8) {
          value = value.slice(0, -1)
          continue
        }
        value += String.fromCharCode(byte)
      }
    }
    const cleanup = () => {
      process.stdin.off('data', onData)
      process.stdin.setRawMode(false)
      process.stdin.pause()
    }
    process.stdin.on('data', onData)
  })
}

function run(command: string, args: string[], input?: string): void {
  const result = spawnSync(command, args, {
    input,
    stdio: input === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'],
  })
  if (result.status !== 0) throw new Error(`${command} failed`)
}

const accessKey = await promptSecret('R2 access key ID')
const secretKey = await promptSecret('R2 secret access key')
if (!accessKey || !secretKey) throw new Error('R2 credentials cannot be empty')

const [script, service, timer] = await Promise.all([
  readFile('templates/r2-backup/t-oracle-r2-backup', 'utf8'),
  readFile('templates/r2-backup/t-oracle-r2-backup.service', 'utf8'),
  readFile('templates/r2-backup/t-oracle-r2-backup.timer', 'utf8'),
])

const endpoint = `https://${accountId}.r2.cloudflarestorage.com`
const config = `[r2]\ntype = s3\nprovider = Cloudflare\naccess_key_id = ${accessKey}\nsecret_access_key = ${secretKey}\nendpoint = ${endpoint}\n`
const remoteScript = script.replace(
  'REMOTE=r2:t-oracle-backups/t-oracle',
  `REMOTE=r2:${bucket}/t-oracle`
)

run('ssh', [
  target,
  'sudo install -d -m 0700 /etc/rclone /usr/local/sbin /etc/systemd/system',
])
run('ssh', [target, 'sudo tee /etc/rclone/rclone.conf >/dev/null'], config)
run('ssh', [target, 'sudo chmod 0600 /etc/rclone/rclone.conf'])
run(
  'ssh',
  [target, 'sudo tee /usr/local/sbin/t-oracle-r2-backup >/dev/null'],
  remoteScript
)
run('ssh', [target, 'sudo chmod 0755 /usr/local/sbin/t-oracle-r2-backup'])
run(
  'ssh',
  [
    target,
    'sudo tee /etc/systemd/system/t-oracle-r2-backup.service >/dev/null',
  ],
  service
)
run(
  'ssh',
  [target, 'sudo tee /etc/systemd/system/t-oracle-r2-backup.timer >/dev/null'],
  timer
)
run('ssh', [target, 'sudo dnf install -y curl'])
run('ssh', [
  target,
  'sudo curl --fail --silent --show-error --location https://rclone.org/install.sh --output /tmp/rclone-install.sh',
])
run('ssh', [
  target,
  "sudo sh -c 'if ! command -v rclone >/dev/null 2>&1; then bash /tmp/rclone-install.sh; fi'",
])
run('ssh', [target, 'sudo rm -f /tmp/rclone-install.sh'])
run('ssh', [target, 'sudo rclone version >/dev/null'])
run('ssh', [target, 'sudo systemctl daemon-reload'])
run('ssh', [target, 'sudo systemctl enable --now t-oracle-r2-backup.timer'])

console.log(styleText('green', `✓ Installed R2 backup service on ${target}`))
