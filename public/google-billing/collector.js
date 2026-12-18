// SPDX-License-Identifier: MPL-2.0
/* Read-only built-in billing collector, evaluated in permitted account frames. */
(() => {
  const origin = location.origin
  if (origin === 'https://accounts.google.com') return { kind: 'login', blocked: /disallowed_useragent|This browser or app may not be secure|此浏览器或应用可能不安全/i.test(document.body?.textContent ?? '') }
  if (origin === 'https://aistudio.google.com' && location.pathname === '/billing') {
    const accountId = new URL(location.href).searchParams.get('billing')
    const projectId = new URL(location.href).searchParams.get('project')
    // During account switches the old payment frame may remain attached. Host cross-checks both IDs.
    const shown = [...document.querySelectorAll('button')].some(button => accountId && button.textContent?.includes(accountId))
    return { kind: 'billing', accountId: shown ? accountId : null, projectId: projectId || undefined }
  }
  if (origin === 'https://payments.google.com') {
    const amounts = [...document.querySelectorAll('.b3-balance-card-headline')].filter(element => element.getClientRects().length)
    const accounts = [...new Set((document.body?.textContent ?? '').match(/Cloud Prepay\s+[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}/g) ?? [])]
    if (amounts.length !== 1 || accounts.length !== 1) return { kind: 'pending' }
    return { kind: 'balance', accountId: accounts[0].replace(/^Cloud Prepay\s+/u, ''), balanceText: amounts[0].textContent?.trim(), locale: document.documentElement.lang || 'en-US' }
  }
  return { kind: 'unrelated' }
})()
