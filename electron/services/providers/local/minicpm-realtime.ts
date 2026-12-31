// SPDX-License-Identifier: MPL-2.0

// Public minicpmo-serve /v1/realtime, not the private llama.cpp-omni worker.
// https://huggingface.co/openbmb/MiniCPM-o-5_5-GPTQ#realtime-server
export const miniCpmRealtime = {
  sampleRate: 16000,
  unitSeconds: 1,
  outputRate: 24000,
  mode(video: boolean) { return video ? 'omni' : 'audio' },
  init(instructions: string, tools: readonly object[], wav?: string) {
    return {
      fc_duplex: true, generate_audio: !!wav,
      ...(wav && { tts_prompt_audio: wav }),
      system_prompt: instructions,
      tools: tools.map(fn => ({ type: 'function', function: fn })),
    }
  },
}
