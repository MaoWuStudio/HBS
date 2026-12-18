// SPDX-License-Identifier: MPL-2.0
export { builtinTemplates } from './motion/builtinTemplates/index.ts'
export { validateMotionHtml } from './motion/htmlValidator.ts'
export { sdkShim } from './motion/sdkShim.ts'
export { configureHtml, mergeParams, motionTokens, readSubject } from './motion/subjectTokenInjector.ts'
export { browserRasterizer } from './motion/browserRasterizer.ts'
export { frames, rasterizeCard, compositeCard } from './motion/offlineRgbaPipe.ts'
export type { FrameRasterizer, RasterSpec } from './motion/offlineRgbaPipe.ts'
export { startVideoEngine } from './mcp/server.ts'
