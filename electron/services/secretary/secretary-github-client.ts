// SPDX-License-Identifier: MPL-2.0
import https from 'node:https'
import http from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { redactConnectionValue } from '../connections/connection-redaction'
import { record } from './secretary-validation'

const MAX_GITHUB_RESPONSE_BYTES = 4 * 1024 * 1024
const DEFAULT_GITHUB_TIMEOUT_MS = 20_000
const READ_BACKOFF_MS = 350

export interface GithubHttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH'
  url: string
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal
}

export interface GithubHttpResponse {
  status: number
  headers: Record<string, string | undefined>
  text: string
}

export type GithubHttpTransport = (request: GithubHttpRequest) => Promise<GithubHttpResponse>

export interface GithubClientConfig {
  apiBaseUrl: string
  token: string
  transport?: GithubHttpTransport
  checkAccess?: () => void
  onAttempt?: () => void
  retryRead?: boolean
  onExhausted?: (retryAt:number) => void
}

export interface GithubPullSummary {
  number: number
  title: string
  state: string
  draft: boolean
  author: string
  headSha: string
  headRef: string
  baseRef: string
  htmlUrl: string
  updatedAt: string
  body: string
}

export interface GithubPullDetail extends GithubPullSummary {
  mergeable: boolean | null
  mergeableState: string
  additions: number
  deletions: number
  changedFiles: number
  checksSummary: {
    total: number
    passed: number
    failed: number
    pending: number
    items: { name: string; status: string; conclusion: string | null }[]
  }
  files: {
    filename: string
    status: string
    additions: number
    deletions: number
    patch?: string
  }[]
  comments: {
    author: string
    createdAt: string
    body: string
  }[]
}

export const defaultGithubTransport: GithubHttpTransport = (request) => new Promise((resolve, reject) => {
  const url = new URL(request.url)
  const client = url.protocol === 'https:' ? https : http
  let settled = false
  const finish = (fn: () => void) => {
    if (settled) return
    settled = true
    fn()
  }
  const req = client.request({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method: request.method,
    headers: request.headers,
    timeout: DEFAULT_GITHUB_TIMEOUT_MS,
    signal: request.signal,
  }, (res) => {
    const chunks: Buffer[] = []
    let bytes = 0
    res.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_GITHUB_RESPONSE_BYTES) {
        req.destroy()
        finish(() => reject(new GithubRequestError('GitHub API 响应超出上限。')))
        return
      }
      chunks.push(chunk)
    })
    res.on('end', () => {
      const headers: Record<string, string | undefined> = {}
      for (const [key, val] of Object.entries(res.headers)) {
        headers[key.toLowerCase()] = Array.isArray(val) ? val[0] : val
      }
      finish(() => resolve({
        status: res.statusCode ?? 0,
        headers,
        text: Buffer.concat(chunks, bytes).toString('utf8'),
      }))
    })
    res.on('error', (err) => finish(() => reject(err)))
  })
  req.on('timeout', () => {
    req.destroy()
    finish(() => reject(new GithubRequestError('GitHub API 请求超时，请检查网络或代理。', true)))
  })
  req.on('error', (err) => finish(() => reject(err)))
  if (request.body !== undefined) req.write(request.body)
  req.end()
})

function buildGithubUrl(baseUrl: string, apiPath: string): string {
  const cleanBase = baseUrl.replace(/\/+$/u, '')
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`
  return `${cleanBase}${cleanPath}`
}

// Only locally authored messages reach the account panel, the ledger and IM.
export class GithubRequestError extends Error {
  constructor(message: string, readonly retryable = false, readonly status?: number) { super(message) }
}

function transportError(error: unknown): GithubRequestError {
  if (error instanceof GithubRequestError) return error
  const code = record(error) && typeof error.code === 'string' ? error.code : ''
  const text = error instanceof Error ? error.message : ''
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/u.test(code)) {
    return new GithubRequestError('无法验证 GitHub 的 TLS 证书，请检查系统时间、证书和代理设置。')
  }
  if (/before secure TLS connection was established/iu.test(text)) {
    return new GithubRequestError('连接 GitHub 时在 TLS 握手完成前断开，请检查网络或代理。', true)
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
    return new GithubRequestError('GitHub API 请求超时，请检查网络或代理。', true)
  }
  if (code === 'EAI_AGAIN' || code === 'ENOTFOUND') {
    return new GithubRequestError('无法解析 GitHub 主机名，请检查 API 地址或 DNS 设置。', code === 'EAI_AGAIN')
  }
  if (['ECONNRESET','EPIPE','ECONNABORTED','ENETUNREACH','EHOSTUNREACH','ECONNREFUSED'].includes(code)
    || /socket hang up|ECONNRESET/iu.test(text)) {
    return new GithubRequestError('GitHub 网络连接中断，请检查网络或代理。', true)
  }
  return new GithubRequestError('GitHub 网络请求失败，请检查 API 地址、网络或代理。')
}

function httpError({ status, headers }: GithubHttpResponse) {
  if (status === 401) return new GithubRequestError('GitHub 身份验证失败（401），请重新连接账号或检查令牌。', false, status)
  if (status === 403) return new GithubRequestError('GitHub 拒绝访问（403），请核对账号权限和组织授权。', false, status)
  if (status === 404) return new GithubRequestError('GitHub 资源不存在或不可见（404），请核对地址和访问权限。', false, status)
  const transient = [408, 500, 502, 503, 504].includes(status)
  const retryable = transient && !headers['retry-after'] && headers['x-ratelimit-remaining'] !== '0'
  return new GithubRequestError(transient ? `GitHub 服务暂时不可用（${status}），请稍后再试。` : `GitHub API 请求失败（${status}）。`, retryable, status)
}

export class GithubRateLimit extends Error {
  constructor(readonly retryAt: number) {
    super('GitHub API 已限流，请稍后再试。')
  }
}

// Only quota failures stop other calls. A repository-level 403 must leave
// unrelated repositories accessible. Preserve no upstream text or IP address.
function rateLimit(response: GithubHttpResponse, message: string) {
  if (response.status !== 403 && response.status !== 429) return
  const headers = response.headers
  const exhausted = headers['x-ratelimit-remaining'] === '0'
  const retry = headers['retry-after']?.trim()
  if (response.status !== 429 && !exhausted && !retry && !/rate limit|abuse detection/iu.test(message)) return
  const now = Date.now()
  const delay = retry && /^\d+$/u.test(retry) ? now + Number(retry)*1000 : Date.parse(retry ?? '')
  const reset = exhausted ? Number(headers['x-ratelimit-reset'])*1000 : NaN
  const until = Math.max(0,...[delay,reset].filter(t => Number.isSafeInteger(t) && t > now && t <= 8.64e15))
  // GitHub asks clients to wait at least a minute when no usable header is supplied.
  return new GithubRateLimit(until || now + 60_000)
}

export async function githubRequest(
  config: GithubClientConfig,
  method: GithubHttpRequest['method'],
  apiPath: string,
  options?: { body?: Record<string, unknown>; etag?: string; signal?: AbortSignal },
): Promise<{ status: number; etag?: string; scopes?:string; nextPage?:boolean; data: unknown }> {
  const transport = config.transport ?? defaultGithubTransport
  const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    ...(config.token && {authorization: `Bearer ${config.token}`}),
    'user-agent': 'HongBaoShu-Secretary/0.1',
    'x-github-api-version': '2022-11-28',
    ...(options?.etag ? { 'if-none-match': options.etag } : {}),
    ...(payload !== undefined ? { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(payload)) } : {}),
  }
  const request = { method, url: buildGithubUrl(config.apiBaseUrl, apiPath), headers, body: payload, signal: options?.signal }
  const send = async () => {
    request.signal?.throwIfAborted()
    config.checkAccess?.()
    config.onAttempt?.()
    let response: GithubHttpResponse
    try {
      response = await transport(request)
    } catch (error) {
      request.signal?.throwIfAborted()
      throw transportError(error)
    }
    request.signal?.throwIfAborted()
    return decodeResponse(config, response, options?.etag)
  }
  try {
    return await send()
  } catch (error) {
    if (method !== 'GET' || config.retryRead === false || !(error instanceof GithubRequestError && error.retryable)) throw error
    await wait(READ_BACKOFF_MS, undefined, { signal: request.signal })
    return send()
  }
}

function decodeResponse(config: GithubClientConfig, response: GithubHttpResponse, etag?: string) {
  if (config.onExhausted && response.headers['x-ratelimit-remaining']==='0'
    && (response.status===304 || response.status>=200 && response.status<300)) {
    const reset = Number(response.headers['x-ratelimit-reset'])*1000
    if (Number.isSafeInteger(reset) && reset>Date.now() && reset<=8.64e15) config.onExhausted(reset)
  }
  if (response.status === 304) {
    return { status: 304, etag: response.headers.etag ?? etag, data: null }
  }
  let parsed: unknown = null
  if (response.text.trim()) {
    try { parsed = JSON.parse(response.text) } catch { parsed = { message: response.text.slice(0, 300) } }
  }
  if (response.status < 200 || response.status >= 300) {
    const apiMessage = record(parsed) && typeof parsed.message === 'string' ? parsed.message : `HTTP ${response.status}`
    const limited = rateLimit(response,apiMessage)
    if (limited) throw limited
    throw httpError(response)
  }
  return { status: response.status, etag: response.headers.etag, scopes:response.headers['x-oauth-scopes'],
    nextPage:/rel="next"/iu.test(response.headers.link ?? ''),data: redactConnectionValue(parsed,config.token ? [config.token] : []) }
}

function splitRepo(repo: string): [string, string] {
  const parts = repo.trim().split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error(`无效的仓库标识：${repo}`)
  return [encodeURIComponent(parts[0]), encodeURIComponent(parts[1])]
}

function parsePullSummary(item: Record<string, unknown>): GithubPullSummary {
  const user = record(item.user) ? item.user : {}
  const head = record(item.head) ? item.head : {}
  const base = record(item.base) ? item.base : {}
  return {
    number: Number(item.number ?? 0),
    title: typeof item.title === 'string' ? item.title : '',
    state: typeof item.state === 'string' ? item.state : 'open',
    draft: item.draft === true,
    author: typeof user.login === 'string' ? user.login : 'unknown',
    headSha: typeof head.sha === 'string' ? head.sha : '',
    headRef: typeof head.ref === 'string' ? head.ref : '',
    baseRef: typeof base.ref === 'string' ? base.ref : '',
    htmlUrl: typeof item.html_url === 'string' ? item.html_url : '',
    updatedAt: typeof item.updated_at === 'string' ? item.updated_at : '',
    body: typeof item.body === 'string' ? item.body.slice(0, 6_000) : '',
  }
}

export async function verifyGithubAccount(config: GithubClientConfig, signal?: AbortSignal): Promise<{ login: string; name: string; htmlUrl: string;grantedScopes?:string[] }> {
  const { data,scopes } = await githubRequest(config, 'GET', '/user', { signal })
  if (!record(data) || typeof data.login !== 'string' || !data.login) {
    throw new Error('无法从 GitHub API 读取账号信息。')
  }
  return {
    login: data.login,...(scopes && {grantedScopes:scopes.split(',').map(s=>s.trim()).filter(Boolean)}),
    name: typeof data.name === 'string' ? data.name : data.login,
    htmlUrl: typeof data.html_url === 'string' ? data.html_url : `https://github.com/${data.login}`,
  }
}

export async function pollRepoOpenPulls(
  config: GithubClientConfig,
  repo: string,
  etag?: string,
  signal?: AbortSignal,
): Promise<{ modified: boolean; etag?: string; pulls: GithubPullSummary[] }> {
  const [owner, name] = splitRepo(repo)
  const res = await githubRequest(
    config,
    'GET',
    `/repos/${owner}/${name}/pulls?state=open&sort=updated&direction=desc&per_page=15`,
    { etag, signal },
  )
  if (res.status === 304) {
    return { modified: false, etag: res.etag, pulls: [] }
  }
  const items = Array.isArray(res.data) ? res.data.filter(record).map(parsePullSummary).filter(pr => pr.number > 0) : []
  return { modified: true, etag: res.etag, pulls: items }
}

export async function fetchPullRequestDetail(
  config: GithubClientConfig,
  repo: string,
  pullNumber: number,
  signal?: AbortSignal,
): Promise<GithubPullDetail> {
  if (!Number.isInteger(pullNumber) || pullNumber <= 0) throw new Error('PR 编号无效。')
  const [owner, name] = splitRepo(repo)
  const prRes = await githubRequest(config, 'GET', `/repos/${owner}/${name}/pulls/${pullNumber}`, { signal })
  if (!record(prRes.data)) throw new Error('无法读取 PR 详情。')
  const summary = parsePullSummary(prRes.data)
  const [filesRes, commentsRes, checksRes] = await Promise.all([
    githubRequest(config, 'GET', `/repos/${owner}/${name}/pulls/${pullNumber}/files?per_page=30`, { signal }).catch(() => ({ data: [] })),
    githubRequest(config, 'GET', `/repos/${owner}/${name}/issues/${pullNumber}/comments?per_page=15`, { signal }).catch(() => ({ data: [] })),
    summary.headSha
      ? githubRequest(config, 'GET', `/repos/${owner}/${name}/commits/${encodeURIComponent(summary.headSha)}/check-runs?per_page=30`, { signal }).catch(() => ({ data: {} }))
      : Promise.resolve({ data: {} }),
  ])

  const files = Array.isArray(filesRes.data)
    ? filesRes.data.filter(record).map(f => ({
        filename: typeof f.filename === 'string' ? f.filename : '',
        status: typeof f.status === 'string' ? f.status : 'modified',
        additions: Number(f.additions ?? 0),
        deletions: Number(f.deletions ?? 0),
        ...(typeof f.patch === 'string' ? { patch: f.patch.slice(0, 2_400) } : {}),
      }))
    : []

  const comments = Array.isArray(commentsRes.data)
    ? commentsRes.data.filter(record).map(c => ({
        author: record(c.user) && typeof c.user.login === 'string' ? c.user.login : 'unknown',
        createdAt: typeof c.created_at === 'string' ? c.created_at : '',
        body: typeof c.body === 'string' ? c.body.slice(0, 1_500) : '',
      }))
    : []

  const rawRuns = record(checksRes.data) && Array.isArray(checksRes.data.check_runs)
    ? checksRes.data.check_runs.filter(record)
    : []
  let passed = 0, failed = 0, pending = 0
  const checkItems = rawRuns.map(run => {
    const status = typeof run.status === 'string' ? run.status : 'unknown'
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion : null
    if (status !== 'completed') pending++
    else if (conclusion === 'success' || conclusion === 'neutral' || conclusion === 'skipped') passed++
    else failed++
    return {
      name: typeof run.name === 'string' ? run.name : 'check',
      status,
      conclusion,
    }
  })

  return {
    ...summary,
    mergeable: typeof prRes.data.mergeable === 'boolean' ? prRes.data.mergeable : null,
    mergeableState: typeof prRes.data.mergeable_state === 'string' ? prRes.data.mergeable_state : 'unknown',
    additions: Number(prRes.data.additions ?? 0),
    deletions: Number(prRes.data.deletions ?? 0),
    changedFiles: Number(prRes.data.changed_files ?? files.length),
    checksSummary: {
      total: checkItems.length,
      passed,
      failed,
      pending,
      items: checkItems.slice(0, 20),
    },
    files,
    comments,
  }
}

export async function submitPullRequestReview(
  config: GithubClientConfig,
  repo: string,
  pullNumber: number,
  input: { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string; commitId?: string },
  signal?: AbortSignal,
): Promise<{ id: number; state: string; htmlUrl: string }> {
  const [owner, name] = splitRepo(repo)
  const payload: Record<string, unknown> = {
    event: input.event,
    ...(input.body?.trim() ? { body: input.body.trim() } : input.event !== 'APPROVE' ? { body: 'Reviewed by assistant.' } : {}),
    ...(input.commitId ? { commit_id: input.commitId } : {}),
  }
  const { data } = await githubRequest(config, 'POST', `/repos/${owner}/${name}/pulls/${pullNumber}/reviews`, { body: payload, signal })
  return {
    id: record(data) ? Number(data.id ?? 0) : 0,
    state: record(data) && typeof data.state === 'string' ? data.state : input.event,
    htmlUrl: record(data) && typeof data.html_url === 'string' ? data.html_url : '',
  }
}

export async function mergePullRequest(
  config: GithubClientConfig,
  repo: string,
  pullNumber: number,
  input?: { mergeMethod?: 'merge' | 'squash' | 'rebase'; commitTitle?: string; commitMessage?: string; sha?: string },
  signal?: AbortSignal,
): Promise<{ merged: boolean; sha: string; message: string }> {
  const [owner, name] = splitRepo(repo)
  const payload: Record<string, unknown> = {
    merge_method: input?.mergeMethod ?? 'squash',
    ...(input?.commitTitle?.trim() ? { commit_title: input.commitTitle.trim() } : {}),
    ...(input?.commitMessage?.trim() ? { commit_message: input.commitMessage.trim() } : {}),
    ...(input?.sha?.trim() ? { sha: input.sha.trim() } : {}),
  }
  const { data } = await githubRequest(config, 'PUT', `/repos/${owner}/${name}/pulls/${pullNumber}/merge`, { body: payload, signal })
  return {
    merged: record(data) ? Boolean(data.merged) : true,
    sha: record(data) && typeof data.sha === 'string' ? data.sha : '',
    message: record(data) && typeof data.message === 'string' ? data.message : 'Pull Request merged',
  }
}

export async function closePullRequest(
  config: GithubClientConfig,
  repo: string,
  pullNumber: number,
  input?: { comment?: string },
  signal?: AbortSignal,
): Promise<{ state: string; htmlUrl: string }> {
  const [owner, name] = splitRepo(repo)
  if (input?.comment?.trim()) {
    await githubRequest(
      config,
      'POST',
      `/repos/${owner}/${name}/issues/${pullNumber}/comments`,
      { body: { body: input.comment.trim() }, signal },
    )
  }
  const { data } = await githubRequest(
    config,
    'PATCH',
    `/repos/${owner}/${name}/pulls/${pullNumber}`,
    { body: { state: 'closed' }, signal },
  )
  return {
    state: record(data) && typeof data.state === 'string' ? data.state : 'closed',
    htmlUrl: record(data) && typeof data.html_url === 'string' ? data.html_url : '',
  }
}

export async function listGithubRepos(config: GithubClientConfig, page:number, query:string) {
  const {data} = await githubRequest(config,'GET','/user/repos?sort=pushed&direction=desc&per_page=100&page='+page)
  if (!Array.isArray(data)) throw new Error('仓库列表格式无效。')
  return {items:data.flatMap((repo:unknown) => record(repo) && typeof repo.full_name === 'string' && repo.full_name.toLowerCase().includes(query.toLowerCase()) ? [repo.full_name] : []),
    nextPage:data.length === 100 ? page+1 : null}
}
