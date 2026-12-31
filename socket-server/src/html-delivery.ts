// Match only explicit requests to create a new, standalone HTML artifact.
// Ambiguous edits, quoted tasks and ordinary questions keep their usual policy.
export function deliveryKind(text: string): 'slides' | 'site' | undefined {
  if (text.length > 3000 || /~~~|\x60\x60\x60|<html\b/i.test(text)) return
  const request = text.trim().toLowerCase()
  if (!/^(?:请|麻烦|帮我|给|为|制作|创建|生成|做[一份个]|(?:please )?(?:create|build|make|generate)\b)/.test(request)) return
  if (!/(?:独立|单文件|离线|单个)(?:的)?\s*html\b|\b(?:standalone|self-contained|single[- ]file) html\b/.test(request)) return
  if (/怎么做|如何|请问|深度思考|高推理|pptx|powerpoint|[?？]|[“「‘"'\x60>]|(?:不要|不用|无需|别|不需要|禁止)[^，。；,;!]{0,12}(?:html|网站|网页|演示|幻灯|创建|生成|做)|\b(no|avoid|without|not)\b/.test(request)) return
  if (!/做|制作|创建|生成|搭建|构建|\b(create|build|make|generate)\b/.test(request)) return
  if (/演示文稿|演示稿|幻灯片|\b(slides?|slide deck|presentation)\b/.test(request)) return 'slides'
  if (/网页|网站|落地页|html\s*页面|\b(website|web ?page|landing page|html page)\b/.test(request)) return 'site'
}

const common = '用户的格式与限制优先。先用一次短写入把可运行的主体存到目标文件，再分段补全并检查，避免大文件单次生成超时。首段只写布局和一个完整内容单元；后续复用样式和数据结构，每次约 1500 Token 以内。用最少代码做完核心体验，不堆装饰。'
const tips = {
  slides: '每页只讲一个要点。用原创内联图解呈现关系，按画布比例整体缩放。打印时用 @page 设置页面尺寸和零边距，覆盖屏幕的隐藏、定位及缩放，全部页面按文档流每页一张，末页不强制换页，隐藏控件。核对页数、翻页、投屏可读性、可查出处。',
  site: '启动时务必显示默认页面，确保首屏可操作，用真实内容和有辨识度的图形。手机窄屏避免定宽溢出，保证主操作可达。沿用户的实际操作走到最终结果；核对点击保存后立即刷新、重开、导出文件内容等要求，不用模拟成功代替功能。',
}

export function deliveryHint(text: string): string {
  const kind = deliveryKind(text)
  return kind ? '\n\n[HTML 交付建议] ' + common + tips[kind] + '交付前按权限做实际验证，区分已验证与未验证项，给出文件路径。' : ''
}
