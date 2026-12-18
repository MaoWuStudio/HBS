// SPDX-License-Identifier: MPL-2.0
import type { MP4Clip } from '@webav/av-cliper'
import { t } from '../i18n.ts'

export type LutPresetId = 'none' | 'clear' | 'gold' | 'cold' | 'pop' | 'bw'
export type CameraPresetId = 'none' | 'slow_push' | 'push' | 'pull' | 'react' | 'press' | 'spring'
export type AspectPreset = '16:9' | '9:16' | '9:16_dual' | '4:3' | '1:1'

export interface NormalizedRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface ChromaKeyEffectInput {
  readonly color: string
  readonly similarity?: number
  readonly tolerance?: number
  readonly blend?: number
  readonly despill?: number
}

export interface VideoSegmentEffectsInput {
  readonly lutId?: string | null
  readonly lutIntensity?: number
  readonly exposure?: number
  readonly contrast?: number
  readonly temperature?: number
  readonly cameraPreset?: string
  readonly zoomScale?: number
  readonly chromaKey?: ChromaKeyEffectInput
  readonly dualScreenSplitRatio?: number
}

export interface EffectRenderContext {
  readonly srcWidth: number
  readonly srcHeight: number
  readonly dstWidth: number
  readonly dstHeight: number
  readonly aspect?: AspectPreset
  readonly progress?: number
  readonly cropNorm?: NormalizedRect
  readonly dualTopCropNorm?: NormalizedRect
  readonly dualBottomCropNorm?: NormalizedRect
  readonly dualSwapped?: boolean
  readonly dualBlurStrength?: number
}

export interface LutPresetProfile {
  readonly id: LutPresetId
  readonly name: string
  readonly sat: number
  readonly bri: number
  readonly con: number
  readonly sep: number
  readonly hueDeg: number
  readonly gray: number
}

export const LUT_PRESETS: Readonly<Record<LutPresetId, LutPresetProfile>> = Object.freeze({
  none: { id: 'none', name: '原色', sat: 1, bri: 1, con: 1, sep: 0, hueDeg: 0, gray: 0 },
  clear: { id: 'clear', name: '清透自然', sat: 1.1, bri: 1.06, con: 0.97, sep: 0, hueDeg: 0, gray: 0 },
  gold: { id: 'gold', name: '财经暗金', sat: 1.25, bri: 0.93, con: 1.1, sep: 0.38, hueDeg: -6, gray: 0 },
  cold: { id: 'cold', name: '胶片冷调', sat: 0.82, bri: 0.98, con: 1.08, sep: 0, hueDeg: 14, gray: 0 },
  pop: { id: 'pop', name: '高能综艺', sat: 1.65, bri: 1.03, con: 1.16, sep: 0, hueDeg: 0, gray: 0 },
  bw: { id: 'bw', name: '黑白纪实', sat: 1, bri: 1, con: 1.22, sep: 0, hueDeg: 0, gray: 1 },
})

export const DUAL_SCREEN_MIN_RATIO = 0.20
export const DUAL_SCREEN_MAX_RATIO = 0.55
export const DUAL_SCREEN_DEFAULT_RATIO = 0.35

export interface CameraTransform {
  readonly preset: CameraPresetId
  readonly scale: number
  readonly offsetX: number
  readonly offsetY: number
}

export interface DualScreenGeometry {
  readonly enabled: boolean
  readonly splitRatio: number
  readonly topUvRect: NormalizedRect
  readonly bottomUvRect: NormalizedRect
  readonly seamBandHalfHeight: number
  readonly blurRadiusNorm: number
}

export interface ResolvedChromaKeyUniforms {
  readonly enabled: boolean
  readonly targetRgb: readonly [number, number, number]
  readonly targetHsv: readonly [number, number, number]
  readonly similarity: number
  readonly blend: number
  readonly despill: number
}

export interface ResolvedEffectUniforms {
  readonly lutId: LutPresetId
  readonly lutIntensity: number
  readonly lutSaturation: number
  readonly lutBrightness: number
  readonly lutContrast: number
  readonly lutSepia: number
  readonly lutHueRad: number
  readonly lutGrayscale: number
  readonly exposureGain: number
  readonly contrastGain: number
  readonly temperatureShift: number
  readonly camera: CameraTransform
  readonly coverUvRect: NormalizedRect
  readonly dualScreen: DualScreenGeometry
  readonly chromaKey: ResolvedChromaKeyUniforms
  readonly isIdentity: boolean
}

export type FrameDrawableSource = VideoFrame | ImageBitmap | HTMLCanvasElement | OffscreenCanvas

export interface VideoEffectProcessor {
  readonly backend: 'webgl2' | 'canvas2d'
  render(
    source: FrameDrawableSource,
    effects: VideoSegmentEffectsInput | undefined,
    context: EffectRenderContext,
  ): HTMLCanvasElement | OffscreenCanvas
  renderToCanvas(
    source: FrameDrawableSource,
    target: HTMLCanvasElement | OffscreenCanvas,
    effects: VideoSegmentEffectsInput | undefined,
    context: Omit<EffectRenderContext, 'dstWidth' | 'dstHeight'> & { dstWidth?: number; dstHeight?: number },
  ): void
  createTickInterceptor(
    getInput: (timeUs: number) => {
      readonly effects?: VideoSegmentEffectsInput
      readonly context: Omit<EffectRenderContext, 'srcWidth' | 'srcHeight'>
    },
  ): MP4Clip['tickInterceptor']
  dispose(): void
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

export function normalizeLutPresetId(lutId: string | null | undefined): LutPresetId {
  if (lutId && Object.hasOwn(LUT_PRESETS, lutId)) {
    return lutId as LutPresetId
  }
  return 'none'
}

export function normalizeCameraPresetId(preset: string | undefined): CameraPresetId {
  switch (preset) {
    case 'slow_push':
    case 'push':
    case 'pull':
    case 'react':
    case 'press':
    case 'spring':
    case 'none':
      return preset
    default:
      return 'none'
  }
}

export function parseHexColorToRgb(color: string): readonly [number, number, number] {
  const cleaned = color.trim().replace(/^(?:#|0x)/iu, '')
  if (!/^[a-f\d]{6}$/iu.test(cleaned)) {
    throw new Error(t('色键颜色格式无效：{{color}}', { color }))
  }
  const r = parseInt(cleaned.slice(0, 2), 16) / 255
  const g = parseInt(cleaned.slice(2, 4), 16) / 255
  const b = parseInt(cleaned.slice(4, 6), 16) / 255
  return [r, g, b] as const
}

export function rgbToHsv(r: number, g: number, b: number): readonly [number, number, number] {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const delta = max - min
  let h = 0
  if (delta > 1e-6) {
    if (max === r) {
      h = ((g - b) / delta) % 6
    } else if (max === g) {
      h = (b - r) / delta + 2
    } else {
      h = (r - g) / delta + 4
    }
    h /= 6
    if (h < 0) h += 1
  }
  const s = max <= 1e-6 ? 0 : delta / max
  return [h, s, max] as const
}

/**
 * Computes camera scale and normalized UV pan offsets matching backend `filterGraphBuilder.ts`
 * `cameraExpression(...)` 1:1.
 */
export function evaluateCameraTransform(
  presetInput: string | undefined,
  zoomScaleInput: number | undefined,
  progressInput: number | undefined,
): CameraTransform {
  const preset = normalizeCameraPresetId(presetInput)
  const zoom = Number.isFinite(zoomScaleInput) && (zoomScaleInput ?? 1) > 0 ? zoomScaleInput! : 1
  const p = clamp(progressInput ?? 0, 0, 1)
  const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(2 - 2 * p, 3) / 2

  let scale = zoom
  let offsetX = 0
  let offsetY = 0

  switch (preset) {
    case 'none':
      scale = zoom
      break
    case 'slow_push':
      scale = 1 + (zoom - 1) * (1 - Math.pow(1 - p, 3))
      break
    case 'push':
      scale = zoom * (1 + 0.14 * ease)
      break
    case 'pull':
      scale = zoom * (1.14 - 0.14 * ease)
      break
    case 'react':
      scale = zoom * (p >= 0.5 ? 1.35 : 1)
      break
    case 'press':
      scale = zoom * (1 + 0.2 * ease)
      offsetX = (0.06 * ease) / scale
      offsetY = (0.03 * ease) / scale
      break
    case 'spring': {
      const q = Math.min(p * 3, 1)
      scale = zoom * (1 + 0.1 * (1 - Math.cos(q * Math.PI * 2.5) * Math.exp(-q * 3)))
      break
    }
  }

  return {
    preset,
    scale: Math.max(0.05, scale),
    offsetX,
    offsetY,
  }
}

/**
 * Computes aspect-preserving cover crop rectangle inside `region`, matching
 * `dualScreen9x16Builder.ts`'s `regionCrop(...)` formula 1:1.
 */
export function computeCoverCropRect(
  region: NormalizedRect,
  srcWidth: number,
  srcHeight: number,
  targetAspect: number,
): NormalizedRect {
  if (srcWidth <= 0 || srcHeight <= 0 || targetAspect <= 0) {
    return region
  }
  const cropW = Math.min(region.w, (region.h * srcHeight * targetAspect) / srcWidth)
  const cropH = Math.min(region.h, (region.w * srcWidth) / (srcHeight * targetAspect))
  return {
    x: region.x + (region.w - cropW) / 2,
    y: region.y + (region.h - cropH) / 2,
    w: cropW,
    h: cropH,
  }
}

export function clampDualScreenSplitRatio(ratio: number | undefined): number {
  const value = Number.isFinite(ratio) ? ratio! : DUAL_SCREEN_DEFAULT_RATIO
  return clamp(value, DUAL_SCREEN_MIN_RATIO, DUAL_SCREEN_MAX_RATIO)
}

export function computeDualScreenGeometry(
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
  splitRatioInput: number | undefined,
  options?: {
    readonly enabled?: boolean
    readonly cropNorm?: NormalizedRect
    readonly topCropNorm?: NormalizedRect
    readonly bottomCropNorm?: NormalizedRect
    readonly swapped?: boolean
    readonly blurStrength?: number
  },
): DualScreenGeometry {
  const enabled = options?.enabled === true
  const splitRatio = clampDualScreenSplitRatio(splitRatioInput)
  const baseArea: NormalizedRect = options?.cropNorm ?? { x: 0, y: 0, w: 1, h: 1 }

  if (!enabled || srcWidth <= 0 || srcHeight <= 0 || dstWidth <= 0 || dstHeight <= 0) {
    return {
      enabled: false,
      splitRatio,
      topUvRect: baseArea,
      bottomUvRect: baseArea,
      seamBandHalfHeight: 0,
      blurRadiusNorm: 0,
    }
  }

  const topFraction = splitRatio
  const bottomFraction = 1 - splitRatio
  const topAspect = dstWidth / Math.max(1, dstHeight * topFraction)
  const bottomAspect = dstWidth / Math.max(1, dstHeight * bottomFraction)

  const defaultTopRegion: NormalizedRect = {
    x: baseArea.x,
    y: baseArea.y,
    w: baseArea.w,
    h: baseArea.h * topFraction,
  }
  const defaultBottomRegion: NormalizedRect = {
    x: baseArea.x,
    y: baseArea.y + baseArea.h * topFraction,
    w: baseArea.w,
    h: baseArea.h * bottomFraction,
  }

  const rawTop = options?.swapped
    ? (options?.bottomCropNorm ?? defaultBottomRegion)
    : (options?.topCropNorm ?? defaultTopRegion)
  const rawBottom = options?.swapped
    ? (options?.topCropNorm ?? defaultTopRegion)
    : (options?.bottomCropNorm ?? defaultBottomRegion)

  return {
    enabled: true,
    splitRatio,
    topUvRect: computeCoverCropRect(rawTop, srcWidth, srcHeight, topAspect),
    bottomUvRect: computeCoverCropRect(rawBottom, srcWidth, srcHeight, bottomAspect),
    seamBandHalfHeight: 0.008,
    blurRadiusNorm: clamp(options?.blurStrength ?? 0.375, 0, 1) * 0.018,
  }
}

/**
 * Pure deterministic parameter mapper from `CompiledTimeline` / `EditIntent` effect fields
 * to single-pass WebGL2 / Canvas2D uniforms.
 */
export function resolveEffectUniforms(
  effects: VideoSegmentEffectsInput | undefined,
  context: EffectRenderContext,
): ResolvedEffectUniforms {
  const lutId = normalizeLutPresetId(effects?.lutId)
  const preset = LUT_PRESETS[lutId]
  const lutIntensity = clamp(effects?.lutIntensity ?? (lutId === 'none' ? 0 : 1), 0, 1)

  const lutSaturation = mix(1, preset.sat, lutIntensity)
  const lutBrightness = mix(1, preset.bri, lutIntensity)
  const lutContrast = mix(1, preset.con, lutIntensity)
  const lutSepia = mix(0, preset.sep, lutIntensity)
  const lutHueRad = (mix(0, preset.hueDeg, lutIntensity) * Math.PI) / 180
  const lutGrayscale = mix(0, preset.gray, lutIntensity)

  const exposure = Number.isFinite(effects?.exposure) ? effects!.exposure! : 0
  const contrast = Number.isFinite(effects?.contrast) ? effects!.contrast! : 0
  const temperature = Number.isFinite(effects?.temperature) ? effects!.temperature! : 0

  // Match filterGraphBuilder.ts:
  // exposure -> 2^exposure; contrast -> (v - 0.5) * (1 + contrast) + 0.5; temperature -> colorbalance rm=+tanh(t), bm=-tanh(t)
  const exposureGain = Math.pow(2, clamp(exposure, -4, 4))
  const contrastGain = Math.max(0, 1 + clamp(contrast, -0.95, 3))
  const temperatureShift = Math.tanh(temperature)

  const camera = evaluateCameraTransform(effects?.cameraPreset, effects?.zoomScale, context.progress)

  const baseArea: NormalizedRect = context.cropNorm ?? { x: 0, y: 0, w: 1, h: 1 }
  const targetAspect = context.dstWidth > 0 && context.dstHeight > 0 ? context.dstWidth / context.dstHeight : 16 / 9
  const coverUvRect = computeCoverCropRect(baseArea, context.srcWidth, context.srcHeight, targetAspect)

  const dualEnabled = context.aspect === '9:16_dual' || effects?.dualScreenSplitRatio !== undefined
  const dualScreen = computeDualScreenGeometry(
    context.srcWidth,
    context.srcHeight,
    context.dstWidth,
    context.dstHeight,
    effects?.dualScreenSplitRatio,
    {
      enabled: dualEnabled,
      cropNorm: baseArea,
      topCropNorm: context.dualTopCropNorm,
      bottomCropNorm: context.dualBottomCropNorm,
      swapped: context.dualSwapped,
      blurStrength: context.dualBlurStrength,
    },
  )

  let chromaKey: ResolvedChromaKeyUniforms = {
    enabled: false,
    targetRgb: [0, 1, 0],
    targetHsv: [1 / 3, 1, 1],
    similarity: 0.15,
    blend: 0.08,
    despill: 0.65,
  }
  if (effects?.chromaKey) {
    const rgb = parseHexColorToRgb(effects.chromaKey.color)
    const hsv = rgbToHsv(rgb[0], rgb[1], rgb[2])
    const sim = clamp(effects.chromaKey.similarity ?? effects.chromaKey.tolerance ?? 0.15, 0.01, 1)
    const blend = clamp(effects.chromaKey.blend ?? 0.08, 0, 1)
    const despill = clamp(effects.chromaKey.despill ?? 0.65, 0, 1)
    chromaKey = {
      enabled: true,
      targetRgb: rgb,
      targetHsv: hsv,
      similarity: sim,
      blend,
      despill,
    }
  }

  const isIdentity =
    !dualScreen.enabled &&
    !chromaKey.enabled &&
    lutId === 'none' &&
    Math.abs(exposure) < 1e-6 &&
    Math.abs(contrast) < 1e-6 &&
    Math.abs(temperature) < 1e-6 &&
    Math.abs(camera.scale - 1) < 1e-6 &&
    Math.abs(camera.offsetX) < 1e-6 &&
    Math.abs(camera.offsetY) < 1e-6 &&
    Math.abs(coverUvRect.x) < 1e-6 &&
    Math.abs(coverUvRect.y) < 1e-6 &&
    Math.abs(coverUvRect.w - 1) < 1e-6 &&
    Math.abs(coverUvRect.h - 1) < 1e-6

  return {
    lutId,
    lutIntensity,
    lutSaturation,
    lutBrightness,
    lutContrast,
    lutSepia,
    lutHueRad,
    lutGrayscale,
    exposureGain,
    contrastGain,
    temperatureShift,
    camera,
    coverUvRect,
    dualScreen,
    chromaKey,
    isIdentity,
  }
}

const VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  // Flip Y so vUv.y = 0 is top of image and vUv.y = 1 is bottom of image.
  vUv = vec2((aPos.x + 1.0) * 0.5, (1.0 - aPos.y) * 0.5);
}
`

const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTexture;
uniform vec4 uCoverRect;
uniform vec3 uCamera;         // (scale, offsetX, offsetY)
uniform int uDualEnabled;
uniform float uDualSplit;
uniform vec4 uDualTopRect;
uniform vec4 uDualBotRect;
uniform vec2 uDualBlur;       // (seamHalfHeight, blurRadiusNorm)

uniform vec4 uLutA;           // (sat, bri, con, sep)
uniform vec2 uLutB;           // (hueRad, gray)
uniform vec3 uGrade;          // (exposureGain, contrastGain, tempShift)

uniform int uChromaEnabled;
uniform vec3 uChromaTargetRgb;
uniform vec3 uChromaTargetHsv;
uniform vec3 uChromaParams;   // (similarity, blend, despill)

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-6;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 rotateHue(vec3 c, float angle) {
  float cosA = cos(angle);
  float sinA = sin(angle);
  vec3 k = vec3(0.57735027);
  return c * cosA + cross(k, c) * sinA + k * dot(k, c) * (1.0 - cosA);
}

vec4 sampleGaussianBackdrop(vec2 uv, float r) {
  vec4 acc = texture(uTexture, clamp(uv, 0.0, 1.0)) * 0.227027;
  vec2 o1 = vec2(r * 1.384615, 0.0);
  vec2 o2 = vec2(0.0, r * 1.384615);
  vec2 o3 = vec2(r * 2.2, r * 2.2);
  vec2 o4 = vec2(r * 2.2, -r * 2.2);
  acc += (texture(uTexture, clamp(uv + o1, 0.0, 1.0)) + texture(uTexture, clamp(uv - o1, 0.0, 1.0))) * 0.12;
  acc += (texture(uTexture, clamp(uv + o2, 0.0, 1.0)) + texture(uTexture, clamp(uv - o2, 0.0, 1.0))) * 0.12;
  acc += (texture(uTexture, clamp(uv + o3, 0.0, 1.0)) + texture(uTexture, clamp(uv - o3, 0.0, 1.0))) * 0.073243;
  acc += (texture(uTexture, clamp(uv + o4, 0.0, 1.0)) + texture(uTexture, clamp(uv - o4, 0.0, 1.0))) * 0.073243;
  return acc;
}

vec4 sampleBaseFrame(vec2 uv) {
  // Apply camera transform (matching zoompan z / x / y)
  vec2 camUv = (uv - 0.5) / uCamera.x + 0.5 + uCamera.yz;

  if (uDualEnabled == 0) {
    vec2 srcUv = uCoverRect.xy + camUv * uCoverRect.zw;
    if (srcUv.x < 0.0 || srcUv.x > 1.0 || srcUv.y < 0.0 || srcUv.y > 1.0) {
      return vec4(0.0, 0.0, 0.0, 1.0);
    }
    return texture(uTexture, srcUv);
  }

  float split = uDualSplit;
  vec4 panelColor;
  if (camUv.y < split) {
    vec2 localUv = vec2(camUv.x, camUv.y / max(0.001, split));
    vec2 srcUv = uDualTopRect.xy + localUv * uDualTopRect.zw;
    bool inBounds = srcUv.x >= 0.0 && srcUv.x <= 1.0 && srcUv.y >= 0.0 && srcUv.y <= 1.0;
    panelColor = inBounds ? texture(uTexture, srcUv) : sampleGaussianBackdrop(camUv, uDualBlur.y);
  } else {
    vec2 localUv = vec2(camUv.x, (camUv.y - split) / max(0.001, 1.0 - split));
    vec2 srcUv = uDualBotRect.xy + localUv * uDualBotRect.zw;
    bool inBounds = srcUv.x >= 0.0 && srcUv.x <= 1.0 && srcUv.y >= 0.0 && srcUv.y <= 1.0;
    panelColor = inBounds ? texture(uTexture, srcUv) : sampleGaussianBackdrop(camUv, uDualBlur.y);
  }

  // Blend soft Gaussian-blurred backdrop across split seam hairline to match canvas_blur aesthetic.
  float seamDist = abs(camUv.y - split);
  if (uDualBlur.x > 0.0 && seamDist < uDualBlur.x) {
    float seamMix = 1.0 - smoothstep(0.0, uDualBlur.x, seamDist);
    vec4 blurBg = sampleGaussianBackdrop(camUv, max(0.004, uDualBlur.y));
    panelColor = mix(panelColor, blurBg, seamMix * 0.55);
  }
  return panelColor;
}

void main() {
  vec4 tex = sampleBaseFrame(vUv);
  vec3 rgb = tex.rgb;

  // 1. Preset LUT color profile (brightness, contrast, saturation, sepia, hue, grayscale)
  rgb *= uLutA.y;
  rgb = (rgb - 0.5) * uLutA.z + 0.5;
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(luma), rgb, uLutA.x);

  if (uLutA.w > 0.0001) {
    vec3 sepiaRgb = vec3(
      dot(rgb, vec3(0.393, 0.769, 0.189)),
      dot(rgb, vec3(0.349, 0.686, 0.168)),
      dot(rgb, vec3(0.272, 0.534, 0.131))
    );
    rgb = mix(rgb, sepiaRgb, uLutA.w);
  }
  if (abs(uLutB.x) > 0.0001) {
    rgb = rotateHue(rgb, uLutB.x);
  }
  if (uLutB.y > 0.0001) {
    float g = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    rgb = mix(rgb, vec3(g), uLutB.y);
  }

  // 2. Exposure / Contrast / Temperature grading (1:1 with filterGraphBuilder.ts)
  rgb *= uGrade.x;
  rgb = (rgb - 0.5) * uGrade.y + 0.5;
  float midWeight = 4.0 * clamp(dot(rgb, vec3(0.299, 0.587, 0.114)), 0.0, 1.0) * (1.0 - clamp(dot(rgb, vec3(0.299, 0.587, 0.114)), 0.0, 1.0));
  rgb.r += uGrade.z * 0.25 * (0.4 + 0.6 * midWeight);
  rgb.b -= uGrade.z * 0.25 * (0.4 + 0.6 * midWeight);
  rgb = clamp(rgb, 0.0, 1.0);

  // 3. HSV Chroma Key + edge despill
  float alpha = tex.a;
  if (uChromaEnabled == 1) {
    vec3 hsv = rgb2hsv(rgb);
    float dh = abs(hsv.x - uChromaTargetHsv.x);
    dh = min(dh, 1.0 - dh) * 2.0;
    float ds = abs(hsv.y - uChromaTargetHsv.y) * 0.45;
    float dv = abs(hsv.z - uChromaTargetHsv.z) * 0.25;
    float dist = sqrt(dh * dh + ds * ds + dv * dv);
    float sim = uChromaParams.x;
    float bl = max(0.001, uChromaParams.y);
    float keyAlpha = smoothstep(sim, sim + bl, dist);
    alpha *= keyAlpha;

    // Edge despill: suppress dominant target key channel near matte boundary.
    float spillFactor = (1.0 - keyAlpha) * uChromaParams.z;
    if (spillFactor > 0.001) {
      if (uChromaTargetRgb.g >= uChromaTargetRgb.r && uChromaTargetRgb.g >= uChromaTargetRgb.b) {
        float avgRB = 0.5 * (rgb.r + rgb.b);
        rgb.g = mix(rgb.g, min(rgb.g, avgRB), spillFactor);
      } else if (uChromaTargetRgb.b >= uChromaTargetRgb.r && uChromaTargetRgb.b >= uChromaTargetRgb.g) {
        float avgRG = 0.5 * (rgb.r + rgb.g);
        rgb.b = mix(rgb.b, min(rgb.b, avgRG), spillFactor);
      } else {
        float avgGB = 0.5 * (rgb.g + rgb.b);
        rgb.r = mix(rgb.r, min(rgb.r, avgGB), spillFactor);
      }
    }
  }

  fragColor = vec4(rgb, alpha);
}
`

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error(t('无法创建 WebGL2 着色器'))
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || 'shader compile error'
    gl.deleteShader(shader)
    throw new Error(t('WebGL2 着色器编译失败：{{info}}', { info }))
  }
  return shader
}

function getSourceDimensions(source: FrameDrawableSource): { readonly width: number; readonly height: number } {
  if ('codedWidth' in source) {
    return {
      width: source.displayWidth || source.codedWidth || 1,
      height: source.displayHeight || source.codedHeight || 1,
    }
  }
  return {
    width: Math.max(1, source.width),
    height: Math.max(1, source.height),
  }
}

function createWorkingCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height)
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    return canvas
  }
  throw new Error(t('当前环境不支持 Canvas 渲染'))
}

function buildCanvas2dFilterString(u: ResolvedEffectUniforms): string {
  const parts: string[] = []
  const brightness = u.lutBrightness * u.exposureGain
  const contrast = u.lutContrast * u.contrastGain
  if (Math.abs(brightness - 1) > 0.001) parts.push(`brightness(${brightness.toFixed(3)})`)
  if (Math.abs(contrast - 1) > 0.001) parts.push(`contrast(${contrast.toFixed(3)})`)
  if (Math.abs(u.lutSaturation - 1) > 0.001) parts.push(`saturate(${u.lutSaturation.toFixed(3)})`)
  const sepia = clamp(u.lutSepia + (u.temperatureShift > 0 ? u.temperatureShift * 0.35 : 0), 0, 1)
  if (sepia > 0.001) parts.push(`sepia(${sepia.toFixed(3)})`)
  const hueDeg = (u.lutHueRad * 180) / Math.PI + (u.temperatureShift < 0 ? -u.temperatureShift * 18 : 0)
  if (Math.abs(hueDeg) > 0.05) parts.push(`hue-rotate(${hueDeg.toFixed(2)}deg)`)
  if (u.lutGrayscale > 0.001) parts.push(`grayscale(${u.lutGrayscale.toFixed(3)})`)
  return parts.length ? parts.join(' ') : 'none'
}

function applyCanvas2dChromaKey(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
  key: ResolvedChromaKeyUniforms,
): void {
  if (!key.enabled) return
  const image = ctx.getImageData(0, 0, width, height)
  const data = image.data
  const [th, ts, tv] = key.targetHsv
  const [tr, tg, tb] = key.targetRgb
  const sim = key.similarity
  const bl = Math.max(0.001, key.blend)
  const despill = key.despill

  for (let i = 0; i < data.length; i += 4) {
    const r = (data[i] ?? 0) / 255
    const g = (data[i + 1] ?? 0) / 255
    const b = (data[i + 2] ?? 0) / 255
    const [h, s, v] = rgbToHsv(r, g, b)
    let dh = Math.abs(h - th)
    dh = Math.min(dh, 1 - dh) * 2
    const ds = Math.abs(s - ts) * 0.45
    const dv = Math.abs(v - tv) * 0.25
    const dist = Math.hypot(dh, ds, dv)
    const t = clamp((dist - sim) / bl, 0, 1)
    const smoothAlpha = t * t * (3 - 2 * t)
    data[i + 3] = Math.round((data[i + 3] ?? 255) * smoothAlpha)

    const spill = (1 - smoothAlpha) * despill
    if (spill > 0.001) {
      if (tg >= tr && tg >= tb) {
        const avg = 0.5 * (r + b)
        data[i + 1] = Math.round(mix(g, Math.min(g, avg), spill) * 255)
      } else if (tb >= tr && tb >= tg) {
        const avg = 0.5 * (r + g)
        data[i + 2] = Math.round(mix(b, Math.min(b, avg), spill) * 255)
      } else {
        const avg = 0.5 * (g + b)
        data[i] = Math.round(mix(r, Math.min(r, avg), spill) * 255)
      }
    }
  }
  ctx.putImageData(image, 0, 0)
}

function renderWithCanvas2d(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  source: FrameDrawableSource,
  uniforms: ResolvedEffectUniforms,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): void {
  ctx.save()
  ctx.clearRect(0, 0, dstWidth, dstHeight)
  ctx.filter = buildCanvas2dFilterString(uniforms)

  // Apply camera scale + translation around center.
  ctx.translate(dstWidth / 2, dstHeight / 2)
  ctx.scale(uniforms.camera.scale, uniforms.camera.scale)
  ctx.translate(-dstWidth / 2 - uniforms.camera.offsetX * dstWidth, -dstHeight / 2 - uniforms.camera.offsetY * dstHeight)

  if (uniforms.dualScreen.enabled) {
    const splitPx = Math.round(dstHeight * uniforms.dualScreen.splitRatio)
    const topRect = uniforms.dualScreen.topUvRect
    const botRect = uniforms.dualScreen.bottomUvRect

    // Blurred backdrop first for seam/margin safety
    ctx.save()
    ctx.filter = `${buildCanvas2dFilterString(uniforms)} blur(14px)`.trim()
    ctx.drawImage(source, 0, 0, srcWidth, srcHeight, 0, 0, dstWidth, dstHeight)
    ctx.restore()

    ctx.drawImage(
      source,
      topRect.x * srcWidth,
      topRect.y * srcHeight,
      topRect.w * srcWidth,
      topRect.h * srcHeight,
      0,
      0,
      dstWidth,
      splitPx,
    )
    ctx.drawImage(
      source,
      botRect.x * srcWidth,
      botRect.y * srcHeight,
      botRect.w * srcWidth,
      botRect.h * srcHeight,
      0,
      splitPx,
      dstWidth,
      dstHeight - splitPx,
    )
  } else {
    const r = uniforms.coverUvRect
    ctx.drawImage(
      source,
      r.x * srcWidth,
      r.y * srcHeight,
      r.w * srcWidth,
      r.h * srcHeight,
      0,
      0,
      dstWidth,
      dstHeight,
    )
  }

  ctx.restore()

  if (uniforms.chromaKey.enabled) {
    applyCanvas2dChromaKey(ctx, dstWidth, dstHeight, uniforms.chromaKey)
  }
}

interface WebGlPipelineState {
  readonly gl: WebGL2RenderingContext
  readonly program: WebGLProgram
  readonly texture: WebGLTexture
  readonly vao: WebGLVertexArrayObject | null
  readonly vbo: WebGLBuffer | null
  readonly locations: {
    readonly uTexture: WebGLUniformLocation | null
    readonly uCoverRect: WebGLUniformLocation | null
    readonly uCamera: WebGLUniformLocation | null
    readonly uDualEnabled: WebGLUniformLocation | null
    readonly uDualSplit: WebGLUniformLocation | null
    readonly uDualTopRect: WebGLUniformLocation | null
    readonly uDualBotRect: WebGLUniformLocation | null
    readonly uDualBlur: WebGLUniformLocation | null
    readonly uLutA: WebGLUniformLocation | null
    readonly uLutB: WebGLUniformLocation | null
    readonly uGrade: WebGLUniformLocation | null
    readonly uChromaEnabled: WebGLUniformLocation | null
    readonly uChromaTargetRgb: WebGLUniformLocation | null
    readonly uChromaTargetHsv: WebGLUniformLocation | null
    readonly uChromaParams: WebGLUniformLocation | null
  }
}

function tryInitWebGl2(canvas: HTMLCanvasElement | OffscreenCanvas): WebGlPipelineState | null {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  }) as WebGL2RenderingContext | null
  if (!gl) return null

  let vs: WebGLShader | null = null
  let fs: WebGLShader | null = null
  let program: WebGLProgram | null = null
  try {
    vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE)
    fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE)
    program = gl.createProgram()
    if (!program) throw new Error(t('无法创建 WebGL2 着色器程序'))
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || 'WebGL2 program link error')
    }
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    vs = null
    fs = null

    const texture = gl.createTexture()
    if (!texture) throw new Error(t('无法创建 WebGL2 纹理'))
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

    const vao = gl.createVertexArray()
    const vbo = gl.createBuffer()
    if (vao) gl.bindVertexArray(vao)
    if (vbo) {
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    }

    return {
      gl,
      program,
      texture,
      vao,
      vbo,
      locations: {
        uTexture: gl.getUniformLocation(program, 'uTexture'),
        uCoverRect: gl.getUniformLocation(program, 'uCoverRect'),
        uCamera: gl.getUniformLocation(program, 'uCamera'),
        uDualEnabled: gl.getUniformLocation(program, 'uDualEnabled'),
        uDualSplit: gl.getUniformLocation(program, 'uDualSplit'),
        uDualTopRect: gl.getUniformLocation(program, 'uDualTopRect'),
        uDualBotRect: gl.getUniformLocation(program, 'uDualBotRect'),
        uDualBlur: gl.getUniformLocation(program, 'uDualBlur'),
        uLutA: gl.getUniformLocation(program, 'uLutA'),
        uLutB: gl.getUniformLocation(program, 'uLutB'),
        uGrade: gl.getUniformLocation(program, 'uGrade'),
        uChromaEnabled: gl.getUniformLocation(program, 'uChromaEnabled'),
        uChromaTargetRgb: gl.getUniformLocation(program, 'uChromaTargetRgb'),
        uChromaTargetHsv: gl.getUniformLocation(program, 'uChromaTargetHsv'),
        uChromaParams: gl.getUniformLocation(program, 'uChromaParams'),
      },
    }
  } catch {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    if (program) gl.deleteProgram(program)
    return null
  }
}

export interface CreateEffectProcessorOptions {
  readonly preferCanvas2d?: boolean
  readonly initialWidth?: number
  readonly initialHeight?: number
}

/**
 * Single-pass WebGL2 frame processor performing LUT + color grading + HSV chroma key/despill
 * + 6 camera presets + 9:16 dual-screen compositing with Gaussian-blurred seam backdrop.
 * Automatically degrades to Canvas2D if WebGL2 is unavailable.
 */
export function createSinglePassVideoEffectProcessor(
  options?: CreateEffectProcessorOptions,
): VideoEffectProcessor {
  const initialW = Math.max(2, Math.floor(options?.initialWidth ?? 1280))
  const initialH = Math.max(2, Math.floor(options?.initialHeight ?? 720))
  const workCanvas = createWorkingCanvas(initialW, initialH)

  let glState: WebGlPipelineState | null = options?.preferCanvas2d ? null : tryInitWebGl2(workCanvas)
  const activeBackend: 'webgl2' | 'canvas2d' = glState ? 'webgl2' : 'canvas2d'
  let fallback2d: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null
  if (!glState) {
    fallback2d = workCanvas.getContext('2d', { willReadFrequently: true }) as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null
  }

  let disposed = false

  function ensureSize(width: number, height: number): void {
    const w = Math.max(2, Math.floor(width))
    const h = Math.max(2, Math.floor(height))
    if (workCanvas.width !== w || workCanvas.height !== h) {
      workCanvas.width = w
      workCanvas.height = h
    }
  }

  function renderWebGl(source: FrameDrawableSource, uniforms: ResolvedEffectUniforms, dstW: number, dstH: number): void {
    if (!glState) return
    const { gl, program, texture, vao, locations } = glState
    ensureSize(dstW, dstH)

    gl.viewport(0, 0, dstW, dstH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(program)
    if (vao) gl.bindVertexArray(vao)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source as TexImageSource)

    gl.uniform1i(locations.uTexture, 0)
    gl.uniform4f(
      locations.uCoverRect,
      uniforms.coverUvRect.x,
      uniforms.coverUvRect.y,
      uniforms.coverUvRect.w,
      uniforms.coverUvRect.h,
    )
    gl.uniform3f(locations.uCamera, uniforms.camera.scale, uniforms.camera.offsetX, uniforms.camera.offsetY)
    gl.uniform1i(locations.uDualEnabled, uniforms.dualScreen.enabled ? 1 : 0)
    gl.uniform1f(locations.uDualSplit, uniforms.dualScreen.splitRatio)
    gl.uniform4f(
      locations.uDualTopRect,
      uniforms.dualScreen.topUvRect.x,
      uniforms.dualScreen.topUvRect.y,
      uniforms.dualScreen.topUvRect.w,
      uniforms.dualScreen.topUvRect.h,
    )
    gl.uniform4f(
      locations.uDualBotRect,
      uniforms.dualScreen.bottomUvRect.x,
      uniforms.dualScreen.bottomUvRect.y,
      uniforms.dualScreen.bottomUvRect.w,
      uniforms.dualScreen.bottomUvRect.h,
    )
    gl.uniform2f(
      locations.uDualBlur,
      uniforms.dualScreen.seamBandHalfHeight,
      uniforms.dualScreen.blurRadiusNorm,
    )
    gl.uniform4f(
      locations.uLutA,
      uniforms.lutSaturation,
      uniforms.lutBrightness,
      uniforms.lutContrast,
      uniforms.lutSepia,
    )
    gl.uniform2f(locations.uLutB, uniforms.lutHueRad, uniforms.lutGrayscale)
    gl.uniform3f(
      locations.uGrade,
      uniforms.exposureGain,
      uniforms.contrastGain,
      uniforms.temperatureShift,
    )
    gl.uniform1i(locations.uChromaEnabled, uniforms.chromaKey.enabled ? 1 : 0)
    gl.uniform3f(
      locations.uChromaTargetRgb,
      uniforms.chromaKey.targetRgb[0],
      uniforms.chromaKey.targetRgb[1],
      uniforms.chromaKey.targetRgb[2],
    )
    gl.uniform3f(
      locations.uChromaTargetHsv,
      uniforms.chromaKey.targetHsv[0],
      uniforms.chromaKey.targetHsv[1],
      uniforms.chromaKey.targetHsv[2],
    )
    gl.uniform3f(
      locations.uChromaParams,
      uniforms.chromaKey.similarity,
      uniforms.chromaKey.blend,
      uniforms.chromaKey.despill,
    )

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  function render(
    source: FrameDrawableSource,
    effects: VideoSegmentEffectsInput | undefined,
    context: EffectRenderContext,
  ): HTMLCanvasElement | OffscreenCanvas {
    if (disposed) throw new Error(t('WebGL2 帧处理器已销毁'))
    const dims = getSourceDimensions(source)
    const srcW = context.srcWidth > 0 ? context.srcWidth : dims.width
    const srcH = context.srcHeight > 0 ? context.srcHeight : dims.height
    const dstW = Math.max(2, Math.floor(context.dstWidth || srcW))
    const dstH = Math.max(2, Math.floor(context.dstHeight || srcH))

    const uniforms = resolveEffectUniforms(effects, {
      ...context,
      srcWidth: srcW,
      srcHeight: srcH,
      dstWidth: dstW,
      dstHeight: dstH,
    })

    if (glState) {
      renderWebGl(source, uniforms, dstW, dstH)
      return workCanvas
    }

    ensureSize(dstW, dstH)
    if (!fallback2d) {
      fallback2d = workCanvas.getContext('2d', { willReadFrequently: true }) as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null
    }
    if (!fallback2d) {
      throw new Error(t('无法获取 Canvas2D 降级上下文'))
    }
    renderWithCanvas2d(fallback2d, source, uniforms, srcW, srcH, dstW, dstH)
    return workCanvas
  }

  function renderToCanvas(
    source: FrameDrawableSource,
    target: HTMLCanvasElement | OffscreenCanvas,
    effects: VideoSegmentEffectsInput | undefined,
    context: Omit<EffectRenderContext, 'dstWidth' | 'dstHeight'> & { dstWidth?: number; dstHeight?: number },
  ): void {
    const dstW = context.dstWidth ?? target.width
    const dstH = context.dstHeight ?? target.height
    const processed = render(source, effects, {
      ...context,
      dstWidth: dstW,
      dstHeight: dstH,
    })
    const ctx = target.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null
    if (!ctx) return
    ctx.drawImage(processed, 0, 0, target.width, target.height)
  }

  function createTickInterceptor(
    getInput: (timeUs: number) => {
      readonly effects?: VideoSegmentEffectsInput
      readonly context: Omit<EffectRenderContext, 'srcWidth' | 'srcHeight'>
    },
  ): MP4Clip['tickInterceptor'] {
    return async (timeUs, tickRet) => {
      const video = tickRet.video
      if (!video || disposed) return tickRet
      const { effects, context } = getInput(timeUs)
      const dims = getSourceDimensions(video)
      const uniforms = resolveEffectUniforms(effects, {
        ...context,
        srcWidth: dims.width,
        srcHeight: dims.height,
      })
      if (uniforms.isIdentity && dims.width === context.dstWidth && dims.height === context.dstHeight) {
        return tickRet
      }
      const processedCanvas = render(video, effects, {
        ...context,
        srcWidth: dims.width,
        srcHeight: dims.height,
      })
      const nextFrame = new VideoFrame(processedCanvas, {
        timestamp: video.timestamp,
        duration: video.duration ?? undefined,
      })
      video.close()
      return {
        ...tickRet,
        video: nextFrame,
      }
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    if (glState) {
      const { gl, program, texture, vao, vbo } = glState
      gl.deleteTexture(texture)
      gl.deleteProgram(program)
      if (vbo) gl.deleteBuffer(vbo)
      if (vao) gl.deleteVertexArray(vao)
      glState = null
    }
    fallback2d = null
  }

  return {
    get backend() {
      return activeBackend
    },
    render,
    renderToCanvas,
    createTickInterceptor,
    dispose,
  }
}
