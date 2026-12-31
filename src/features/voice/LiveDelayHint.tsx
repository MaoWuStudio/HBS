// SPDX-License-Identifier: MPL-2.0
import { Clock3, Cpu, Hourglass, Wifi } from 'lucide-react'
import type { LiveIslandSnapshot } from '@shared/live/liveIslandState'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export function LiveDelayHint({ hint }: { hint: NonNullable<LiveIslandSnapshot['delayHint']> }) {
  const text = usePrototypeText()
  const Icon = { network: Wifi, model: Clock3, waiting: Hourglass, 'local-starting': Cpu }[hint]
  return <span className="hbs-live-delay hbs-island-glass" data-delay={hint} role="status">
    <Icon size={14} strokeWidth={2} aria-hidden />
    {hint === 'local-starting' ? text('本地模型正在启动')
      : hint === 'network' ? text('网络延迟较高') : hint === 'model' ? text('模型响应较慢') : text('仍在等待响应')}
  </span>
}
