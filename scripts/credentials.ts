#!/usr/bin/env bun

/**
 * Guided Pulumi credential setup.
 *
 * Usage:
 *   mise run credentials
 *
 * Prompts for the Pulumi secrets used by this project, verifies each stored
 * value with Pulumi, then optionally configures the host-side R2 backup
 * service. Secrets are never placed in command arguments or output.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { styleText } from 'node:util'

const SECRET_KEYS = [
  'cloudflare:apiToken',
  'oci:tenancyOcid',
  'oci:userOcid',
  'oci:fingerprint',
  'oci:privateKey',
] as const
type SecretKey = (typeof SECRET_KEYS)[number]

const CLOUDFLARE_TOKEN_TEMPLATE =
  'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=%2A&zoneId=all&name=toan-infra-pulumi'
const CLOUDFLARE_ACCOUNT_CONFIG_KEY = 'toan-infra:cloudflareAccountId'
const R2_BUCKET_NAME = 't-oracle-backups'

/** Runs Pulumi and returns its result without exposing command output. */
function runPulumi(
  args: string[],
  input?: string
): ReturnType<typeof spawnSync> {
  return spawnSync('pulumi', args, {
    input,
    encoding: 'utf8',
    stdio:
      input === undefined
        ? ['ignore', 'pipe', 'inherit']
        : ['pipe', 'pipe', 'inherit'],
  })
}

/** Reads existing config keys without decrypting their values. */
function existingKeys(): Set<string> {
  const result = runPulumi(['config', '--json'])
  if (result.status !== 0)
    throw new Error('Could not read the selected Pulumi stack')
  const config = JSON.parse(String(result.stdout || '{}')) as Record<
    string,
    unknown
  >
  return new Set(Object.keys(config))
}

/** Reads a visible line from stdin. */
async function prompt(message: string): Promise<string> {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  const answer = await new Promise<string>((resolve) =>
    readline.question(message, resolve)
  )
  readline.close()
  return answer.trim()
}

/** Reads a secret in raw mode and echoes stars, including pasted characters. */
async function promptSecret(message: string): Promise<string> {
  if (!process.stdin.isTTY)
    throw new Error('Secret prompts require an interactive terminal')
  process.stdout.write(message)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  let value = ''
  let stars = 0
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
          if (stars > 0) {
            value = value.slice(0, -1)
            stars -= 1
            process.stdout.write('\b \b')
          }
          continue
        }
        value += String.fromCharCode(byte)
        stars += 1
        process.stdout.write('*')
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

/** Verifies that Pulumi can decrypt a configured secret. */
function verify(key: SecretKey): boolean {
  return runPulumi(['config', 'get', key]).status === 0
}

/** Stores one secret through Pulumi stdin, then verifies it. */
function store(key: SecretKey, value: string): boolean {
  if (!value) throw new Error(`No value supplied for ${key}`)
  const result = runPulumi(['config', 'set', '--secret', key], `${value}\n`)
  return result.status === 0 && verify(key)
}

/** Stores a non-secret Pulumi configuration value through stdin. */
function storeConfig(key: string, value: string): boolean {
  if (!value) throw new Error(`No value supplied for ${key}`)
  return runPulumi(['config', 'set', key], `${value}\n`).status === 0
}

/** Explains the required cross-account Cloudflare token and prints its template. */
function explainCloudflareToken(): void {
  console.log(`
Cloudflare token requirements:
  - User-owned token
  - Zone → DNS → Write
  - Zone → Single Redirect → Edit (the www.shopwatcher.org redirect)
  - Account → Workers R2 Storage → Write
  - Select the existing project zones from src/libs/constants.ts
  - Also select nerdcoder.dev, shopwatcher.org and socom.vn in account
    d6bddb74e0e492ddb7854faeaeca690a
  - Scope Workers R2 Storage to the account that owns t-oracle-backups
  - Do not select the bucket item permission. It cannot create the bucket.

Token template:
  ${CLOUDFLARE_TOKEN_TEMPLATE}

The link pre-fills the permission only. Select the required zones in both
Cloudflare accounts before creating the token.
`)
}

/** Builds a Cloudflare dashboard link with the R2 token form prefilled. */
function r2TokenTemplateUrl(): string {
  const query = new URLSearchParams({
    name: 't-oracle-backup',
    permissionGroupKeys: JSON.stringify([{ key: 'workers_r2', type: 'edit' }]),
  })
  return `https://dash.cloudflare.com/?to=/:account/api-tokens&${query.toString()}`
}

/** Explains the R2 token and bucket setup needed by the host backup service. */
async function explainR2Token(): Promise<void> {
  const tokenUrl = r2TokenTemplateUrl()
  console.log(`
Cloudflare R2 token requirements:
  - The bucket managed by Pulumi is ${R2_BUCKET_NAME}
  - The Pulumi Cloudflare token must include Account → Workers R2 Storage → Write
  - This permission creates, lists, configures, and deletes buckets
  - The host backup service uses separate R2 S3 access keys for object uploads
  - The bucket item permission is for object access and cannot create a bucket

Prefilled token link:
  ${tokenUrl}

Cloudflare shows the Access Key ID and Secret Access Key only once. Copy
both values before continuing.
`)

  const open = await prompt('Open the prefilled R2 token link? [y/N] ')
  if (open.toLowerCase() === 'y') {
    const result = spawnSync('open', [tokenUrl], { stdio: 'inherit' })
    if (result.status !== 0)
      console.log(styleText('yellow', 'Could not open the link automatically'))
  }
}

/** Runs the existing host installer with the selected account ID. */
function installR2BackupService(accountId: string): boolean {
  const result = spawnSync(
    'bun',
    ['run', 'scripts/deploy-r2-backup.ts', 't-oracle'],
    {
      env: { ...process.env, R2_ACCOUNT_ID: accountId },
      stdio: 'inherit',
    }
  )
  return result.status === 0
}

/** Walks through existing and missing Pulumi secrets. */
async function main(): Promise<void> {
  const keys = existingKeys()
  console.log(styleText('cyan', 'Pulumi credentials'))
  console.log(
    'Selected stack secrets: Cloudflare DNS access and OCI provider access.\n'
  )

  for (const key of SECRET_KEYS) {
    if (keys.has(key)) {
      const keep = await prompt(`${key} is already set. Keep it? [Y/n] `)
      if (keep.toLowerCase() !== 'n' && verify(key)) {
        console.log(styleText('green', `✓ Kept and verified ${key}`))
        continue
      }
      if (key === 'cloudflare:apiToken' && keep.toLowerCase() === 'n')
        explainCloudflareToken()
    }

    const value =
      key === 'oci:privateKey'
        ? readFileSync(
            await prompt('OCI private key file path: '),
            'utf8'
          ).trim()
        : await promptSecret(`${key}: `)
    const verified = store(key, value)
    console.log(
      verified
        ? styleText('green', `✓ Stored and verified ${key}`)
        : styleText('yellow', `! Stored ${key}; verification failed`)
    )
  }

  const currentAccountId = runPulumi(['config', 'get', 'cloudflareAccountId'])
  const configuredAccountId =
    currentAccountId.status === 0
      ? String(currentAccountId.stdout || '').trim()
      : ''
  const accountId = await prompt(
    configuredAccountId
      ? `Cloudflare R2 account ID is ${configuredAccountId}. Keep it? [Y/n] `
      : 'Cloudflare account ID for R2 backups: '
  )
  const selectedAccountId =
    configuredAccountId && accountId.toLowerCase() !== 'n'
      ? configuredAccountId
      : configuredAccountId && accountId.toLowerCase() === 'n'
        ? await prompt('New Cloudflare account ID: ')
        : accountId
  if (!selectedAccountId)
    throw new Error('Cloudflare account ID cannot be empty')
  if (storeConfig(CLOUDFLARE_ACCOUNT_CONFIG_KEY, selectedAccountId)) {
    console.log(styleText('green', `✓ Stored ${CLOUDFLARE_ACCOUNT_CONFIG_KEY}`))
  } else {
    throw new Error(`Could not store ${CLOUDFLARE_ACCOUNT_CONFIG_KEY}`)
  }

  await explainR2Token()
  const install = await prompt(
    'Install or refresh the t-oracle R2 backup service now? [y/N] '
  )
  if (install.toLowerCase() === 'y') {
    const installed = installR2BackupService(selectedAccountId)
    console.log(
      installed
        ? styleText('green', '✓ Installed and verified the t-oracle R2 service')
        : styleText('red', '✗ R2 service installation failed')
    )
    if (!installed) process.exitCode = 1
  }

  process.stdin.pause()
  process.stdin.unref()
}

try {
  await main()
} catch (error) {
  console.error(
    styleText('red', `Error: ${error instanceof Error ? error.message : error}`)
  )
  process.exit(1)
}
