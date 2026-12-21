import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GptCredentialStore, PLAN_SCOPE } from './credentials.js'

let dir: string
const post = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
const store = () => new GptCredentialStore({ dir, fetch: post as unknown as typeof fetch })
const save = (extra = {}) => writeFile(join(dir, 'credentials.json'), JSON.stringify({ client_id: 'c', subject: 'sub', access_token: 'old', refresh_token: 'r1', scopes: [PLAN_SCOPE], expires_at: 0, ...extra }))
const onDisk = async () => JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8')) as Record<string, unknown>
const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status })

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gpt-plan-')); post.mockReset() })
afterEach(() => rm(dir, { recursive: true, force: true }))

it('keeps the newer sign-in when its own renewal lost the race', async () => {
  await save()
  post.mockImplementation(async () => {
    await save({ access_token: 'new', refresh_token: 'r2', expires_at: Date.now() + 3_600_000 })
    return answer(400, { error: 'refresh_token_reused' })
  })
  expect(await store().accessToken()).toBe('new')
  expect(await onDisk()).toMatchObject({ access_token: 'new', refresh_token: 'r2' })
})

it('waits while another chat holds the lock, and goes on once that chat dies', async () => {
  await save()
  post.mockImplementation(async () => answer(200, { access_token: 'new', refresh_token: 'r2' }))
  const other = spawn(process.execPath, ['-e', `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(join(dir, 'lock.db'))}); db.exec('BEGIN IMMEDIATE'); console.log('held'); setInterval(() => db, 1000)`])
  await once(other.stdout, 'data')
  const token = store().accessToken()
  await new Promise((resolve) => setTimeout(resolve, 250))
  expect(post).not.toHaveBeenCalled()
  other.kill('SIGKILL')
  expect(await token).toBe('new')
})

it('uses a refresh token once, however many chats renew at the same moment', async () => {
  await save()
  let current = 'r1'
  post.mockImplementation(async (_url, init) => {
    if ((init!.body as URLSearchParams).get('refresh_token') !== current) return answer(400, { error: 'refresh_token_reused' })
    current = 'r2'
    await new Promise((resolve) => setTimeout(resolve, 5))
    return answer(200, { access_token: 'new', refresh_token: 'r2' })
  })
  expect(await Promise.all(Array.from({ length: 8 }, () => store().accessToken()))).toEqual(Array(8).fill('new'))
  expect(post).toHaveBeenCalledOnce()
})

it('names this machine once, however many sign-in pages open together', async () => {
  const urls = await Promise.all([1, 2, 3].map(() => store().startSignIn('http://127.0.0.1:1/auth/callback')))
  expect(new Set(urls.map(({ url }) => new URL(url).searchParams.get('ext_agent_host_id'))).size).toBe(1)
})
