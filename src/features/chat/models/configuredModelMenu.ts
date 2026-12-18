// SPDX-License-Identifier: MPL-2.0
import type { HbsModelView } from '@hongbaoshu/frontend-api/experimental'
import type { ModelMenuTemplateValues } from '@/frontends/default/templates/ModelMenuTemplate'
import { orderChannelModels, orderModelSources } from './modelSelectorPreferences'

/** Shared composer choices: the user's selectable list, grouped by connected channel. */
export function configuredModelMenu(input: {
  models: readonly HbsModelView[]; selectedId?: string | null; vendor: string | null
  setVendor: (id: string | null) => void; pick: (id: string) => void; back: () => void
  text: (text: string) => string; inherit?: { label?: string; selected: boolean; pick: () => void }
  sources?: readonly { name: string; on: boolean; click(): void }[]
  lastModelByChannel?: Readonly<Record<string, string>>
  channelOrder?: readonly string[]; onReorderChannels?: (orderedIds: readonly string[]) => void
}): ModelMenuTemplateValues {
  const rawSources = [...new Map(input.models.map(model => [model.source.id, model.source])).values()]
  const sources = orderModelSources(rawSources, input.channelOrder ?? [])
  const source = sources.find(item => item.id === input.vendor)
  const selected = input.models.find(model => model.id === input.selectedId)
  const tag = (kind?: HbsModelView['source']['kind']) => kind ? input.text({ api: 'API', subscription: 'OAuth', local: '本地' }[kind]) : ''
  return {
    mdDrilled: true, mdTitle: source?.name ?? input.text('模型'), mdTag: tag(source?.kind),
    mdBack: () => input.vendor ? input.setVendor(null) : input.back(), mdShowVendors: !input.vendor,
    mdVendors: sources.map(item => {
      const sample = input.models.find(model => model.source.id === item.id)
      return { id: item.id, hasIco: true, mid: `${item.id} ${item.name}`, model: sample?.description ?? sample?.name, name: item.name, tag: tag(item.kind), has: selected?.source.id === item.id, click: () => input.setVendor(item.id) }
    }),
    onReorderVendors: input.onReorderChannels,
    mdShowItems: Boolean(input.vendor || input.inherit),
    mdItems: input.vendor ? orderChannelModels(input.models, input.vendor, input.selectedId, input.lastModelByChannel?.[input.vendor])
      .map(model => ({ name: (model.favorite ? '★ ' : '') + model.name, on: model.id === input.selectedId, click: () => input.pick(model.id) }))
      : input.sources ? [...input.sources]
        : input.inherit ? [{ name: input.inherit.label ?? input.text('跟随会话模型'), on: input.inherit.selected, click: input.inherit.pick }] : [],
  }
}
