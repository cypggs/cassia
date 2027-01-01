// Match only explicit requests to create a new, standalone HTML artifact.
// Ambiguous edits, quoted tasks and ordinary questions keep their usual policy.
export function deliveryKind(text: string): 'slides' | 'site' | undefined {
  if (text.length > 3000 || !/\bhtml\b/i.test(text) || /~~~|\x60\x60\x60|<html\b/i.test(text)) return
  const request = text.trim().toLowerCase()
  if (!/^(?:请|麻烦|帮我|给|为|制作|创建|生成|做[一份个]|(?:please )?(?:create|build|make|generate)\b)/.test(request)) return
  if (!/(?:独立|单文件|离线|单个)(?:的)?\s*html\b|\b(?:standalone|self-contained|single[- ]file) html\b/.test(request)) return
  if (/怎么做|如何|请问|解释如何|评审现有|检查现有|只给建议|pptx|powerpoint|[?？]|[“「‘"'\x60>]|(?:不要|不用|无需|别|不需要|禁止)[^，。；,;!]{0,12}(?:html|网站|网页|演示|幻灯|创建|生成|做)|\b(no|avoid|without|not)\b/.test(request)) return
  if (!/做|制作|创建|生成|搭建|构建|\b(create|build|make|generate)\b/.test(request)) return
  if (/演示文稿|演示稿|幻灯片|\b(slides?|slide deck|presentation)\b/.test(request)) return 'slides'
  if (/网页|网站|落地页|html\s*页面|\b(website|web ?page|landing page|html page)\b/.test(request)) return 'site'
}

const common = '优先使用自包含 HTML，交付时附工作区相对路径 Markdown 链接，例如 [预览](report.html)，用户可在右栏预览并选择公开发布。用户要求优先。只需简短计划就开始写入，不要在计划阶段展开整份源码。先落盘可运行的首屏，分小段复用样式和数据补全。'
const tips = {
  slides: '每页一个要点，正文精简，优先原创图解。投屏按画布等比缩放，每页预留底部空间，逐页检查溢出，勿靠裁切藏字。打印用 @page 零边距，移除缩放、定位、隐藏和控件，所有页按文档流每张一页，末页不强制换页。核对翻页、打印页数和出处。示例数据明确标注；涉及安全和标准须核对权威原文与适用条件，无法核实不下合规结论。',
  site: '启动时显示完整默认页面，首屏直接可操作。用有辨识度的原创图形，窄屏主操作可达且无遮挡。按实际需求验证关键路径，包括保存后立即刷新仍可恢复、导出内容与预览一致。',
}

export function deliveryHint(text: string): string {
  const kind = deliveryKind(text)
  return kind ? '\n\n[本轮 HTML 交付建议] ' + common + tips[kind] + '验证仅限授权范围，不删除目录或关闭安全保护，如实区分实测和未验证项。' : ''
}
