// SPDX-License-Identifier: MPL-2.0
function indent(body: string, prefix: string) {
  const lines = body.replaceAll('\r', '').split('\n')
  const start = lines.find(s => s.trim())?.match(/^\s*/u)?.[0] ?? ''
  return lines.map(s => prefix + (s.startsWith(start) ? s.slice(start.length) : s)).join('\n')
}

// The adapter remains a complete inspectable Python file, including the component loader.
export function composeAdapter(setup: string, inference: string, files: string[], rate: number | undefined,
  composed: boolean, normalize: boolean) {
  const single = files.filter(f => f.endsWith('.safetensors'))
  return [
    'def build(weights, torch):',
    '    device = torch.device("cuda")',
    '    def component(module, prefix="", filename=' + (single.length === 1 ? JSON.stringify(single[0]) : 'None') + '):',
    '        state = load_file(str(weights / filename))',
    '        key = prefix.rstrip(".") + "." if prefix else ""',
    '        module.load_state_dict({k[len(key):]: v for k, v in state.items() if k.startswith(key)}, strict=True)',
    '        return module.eval().to(device)',
    indent(setup, '    '),
    ...(composed ? [
      '    def prepare_input(request, generator):',
    ] : ['    def generate(request, generator):']),
    ...(rate ? ['        sample_rate = ' + rate, '        target_samples = round(sample_rate * request["seconds"])'] : []),
    ...(rate ? ['        request = dict(request, sample_rate=sample_rate, sampleRate=sample_rate, target_samples=target_samples)'] : []),
    indent(inference, '        '),
    ...(composed ? [
      '    def generate(request, generator):',
      '        value = prepare_input(request, generator)',
      '        if not nets or not torch.is_tensor(value):',
      '            raise TypeError("Expected an input tensor and an ordered network")',
      '        value = value.to(device)',
      '        for module in nets.values():',
      '            value = module(value)',
      ...(rate ? [
        '        value = value.squeeze()',
        '        if value.ndim != 1:',
        '            raise ValueError("Expected mono waveform from the last module")',
        '        value = value[:round(' + rate + ' * request["seconds"])]',
        ...(normalize ? [
          '        value = value.float()',
          '        peak = value.abs().amax()',
          '        if peak > 0:',
          '            value = (value / peak) * (10 ** (-3 / 20))',
        ] : []),
      ] : []),
      '        return value',
    ] : []),
    '    return generate',
    '',
  ].join('\n')
}
