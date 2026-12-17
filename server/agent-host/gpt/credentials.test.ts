import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GptCredentialStore, PLAN_SCOPE } from './credentials.js'

let dir: string
const post = vi.fn<() => Promise<Response>>()
const store = () => new GptCredentialStore({ dir, fetch: post as unknown as typeof fetch })
const save = (extra = {}) => writeFile(join(dir, 'credentials.json'), JSON.stringify({ client_id: 'c', subject: 'sub', access_token: 'old', refresh_token: 'r1', scopes: [PLAN_SCOPE], expires_at: 0, ...extra }))
const onDisk = async () => JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8')) as Record<string, unknown>
const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status })
const lock = () => join(dir, 'renew.lock')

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

it('waits for a live lock, and takes over one left by a chat that died', async () => {
  await save()
  post.mockImplementation(async () => answer(200, { access_token: 'new', refresh_token: 'r2' }))
  await writeFile(lock(), 'someone')
  const token = store().accessToken()
  await new Promise((resolve) => setTimeout(resolve, 250))
  expect(post).not.toHaveBeenCalled()
  await utimes(lock(), new Date(0), new Date(0))
  expect(await token).toBe('new')
  expect(await readdir(dir)).toEqual(['credentials.json'])
})

it('leaves a lock that is no longer its own', async () => {
  await save()
  post.mockImplementation(async () => {
    await writeFile(lock(), 'someone else')
    return answer(200, { access_token: 'new', refresh_token: 'r2' })
  })
  expect(await store().accessToken()).toBe('new')
  expect(await readFile(lock(), 'utf8')).toBe('someone else')
})

it('names this machine once, however many sign-in pages open together', async () => {
  const urls = await Promise.all([1, 2, 3].map(() => store().startSignIn('http://127.0.0.1:1/auth/callback')))
  expect(new Set(urls.map(({ url }) => new URL(url).searchParams.get('ext_agent_host_id'))).size).toBe(1)
})
