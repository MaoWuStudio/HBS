// SPDX-License-Identifier: MPL-2.0
export const builtinPackages = [
  {
    id: 'moss-sfx-v2',
    model: 'MOSS-SoundEffect-v2.0',
    engine: 'OpenMOSS SoundEffect',
    protocol: 'audio',
    kind: 'audio',
    license: 'Apache-2.0',
    hardware: 'NVIDIA CUDA · BF16',
    minimumCompute: 8,
    repository: 'OpenMOSS-Team/MOSS-SoundEffect-v2.0',
    sizeGB: 11.2,
    audio: {
      kinds: ['sfx', 'ambience'],
      minSeconds: 0.1,
      maxSeconds: 30,
      defaultSeconds: 6,
      durationDigits: 1,
      steps: [45, 60, 100],
      defaultSteps: 60,
      sampleRate: 48000,
      promptLanguage: 'zh, en'
    },
    engineId: 'moss'
  },
  {
    id: 'audioldm-s-full-v2',
    model: 'audioldm-s-full-v2',
    engine: 'Diffusers · AudioLDM',
    protocol: 'audio',
    kind: 'audio',
    license: 'CC BY-NC-SA 4.0',
    hardware: 'NVIDIA CUDA',
    repository: 'cvssp/audioldm-s-full-v2',
    sizeGB: 1.69,
    audio: {
      kinds: ['sfx', 'ambience'],
      minSeconds: 0.1,
      maxSeconds: 10,
      defaultSeconds: 5,
      defaultSteps: 30,
      sampleRate: 16000,
      promptLanguage: 'en'
    },
    engineId: 'audioLdm'
  },
  {
    id: 'sd15',
    model: 'stable-diffusion-v1-5',
    engine: 'Diffusers · Stable Diffusion',
    protocol: 'openai',
    kind: 'image',
    license: 'CreativeML Open RAIL-M',
    hardware: 'NVIDIA CUDA · FP16',
    repository: 'stable-diffusion-v1-5/stable-diffusion-v1-5',
    sizeGB: 2.74,
    visual: {
      input: 'text',
      promptLanguage: 'en',
      sizes: ['512x512', '768x512', '512x768']
    },
    engineId: 'sd'
  },
  {
    id: 'animatediff-lightning',
    model: 'AnimateDiff-Lightning-8step',
    engine: 'Diffusers · AnimateDiff',
    protocol: 'openai',
    kind: 'video',
    license: 'CreativeML Open RAIL-M',
    hardware: 'NVIDIA CUDA · FP16',
    repository: 'ByteDance/AnimateDiff-Lightning',
    sizeGB: 0.91,
    basePackage: 'sd15',
    visual: {
      input: 'text',
      promptLanguage: 'en',
      resolution: '288p',
      audio: false,
      negativePrompt: false,
      ratios: ['16:9', '1:1', '9:16'],
      durationSec: 2,
      fps: 8,
      maxFrames: 32
    },
    engineId: 'motion'
  },
  {
    id: 'shap-e',
    model: 'shap-e',
    engine: 'Diffusers · Shap-E',
    protocol: 'model3d',
    kind: 'model3d',
    license: 'MIT',
    hardware: 'NVIDIA CUDA',
    repository: 'openai/shap-e',
    sizeGB: 1.79,
    visual: {
      input: 'text',
      promptLanguage: 'en',
      modes: ['geometry', 'textured']
    },
    engineId: 'shape'
  }
] as const
