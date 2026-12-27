// SPDX-License-Identifier: MPL-2.0
/** Local search vocabulary, separate from model declarations and capability claims. */
export const toolDiscoveryTerms: Readonly<Record<string, readonly string[]>> = {
  transcribe_media: ['转写', '转录', '听写', '录音', '字幕', '音频转文字', '语音识别', '时间戳', '会议录音',
    'speech to text', 'transcribe', 'transcription', 'recording', 'subtitles', 'captions', 'ASR'],
  generate_image: ['生成图片', '画一张', '生图', '图像生成', '文生图', '动图', '矢量图', 'gif', 'svg', 'generate image', 'text to image'],
  generate_audio: ['音效', '环境音', '音频生成', '配乐', 'sound effects', 'ambience', 'generate audio', 'instrumental'],
  generate_3d: ['生成 3D 模型', '生成三维模型', '文生3D', '图生3D', 'generate 3d', 'text to 3d', 'image to 3d'],
  generate_video: ['生成视频', '文生视频', '图生视频', 'generate video', 'text to video'],
  live_watch: ['盯屏', '哨兵', '监看', '等待画面变化', '实时观察', '后台观察', '持续观察', '边操作边看', '画面变化', '实时视听', '视频分析', '进程伴音', 'watch screen', 'monitor window', 'background observation', 'observe_clip'],
  view_image: ['查看图片', '看图', '识别图片', 'view image', 'inspect image'],
  extract_keyframes: ['提取关键帧', '抽帧', '视频抽帧', '关键帧', 'extract keyframes', 'video frames', 'keyframes'],
  web_search: ['网页搜索', '网络搜索', '搜索网页', '上网搜索', 'web search', 'search the web'],
  web_fetch: ['读取网页', '网页抓取', 'fetch page'],
  manage_model_library: ['本地模型', '资源库', '安装模型', '下载模型', '模型适配', '模型部署', '导入模型', '安装本地模型', '硬件检测', '显存', '托管', '能力路由', 'hugging face', 'huggingface.co', 'modelscope', 'modelscope.cn', 'local models', 'install model', 'model deployment', 'GPU', 'weights'],
  manage_plugins: ['插件市场', '安装插件', '插件管理', 'install plugin', '能力合同', '公共能力', '提供方', '公开能力', 'marketplace', 'capability', 'capabilities'],
  deliver_artifact: ['交付文件', '发送文件', 'deliver artifact'],
  file_move: ['移动文件', '重命名', 'move file', 'rename'],
  file_delete: ['回收站', '删除文件', 'recycle bin', 'delete file'],
}
