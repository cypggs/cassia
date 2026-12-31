import test from "node:test";
import assert from "node:assert/strict";
import { deliveryKind, deliveryHint } from "../src/html-delivery.js";

test("base deliverable prompts", () => {
  assert.equal(deliveryKind("帮我做一个好看的中文手机壁纸制作网站，像一本日系手绘文具册。最后能把不带预览辅助线的 900×1950 PNG 保存下来。交付独立 HTML。"), "site");
  assert.equal(deliveryKind("给我做一个安静、有纸质书质感的 2026 年度回顾网站。只存在本机，不要登录，手机电脑都好用。生成独立 HTML。"), "site");
  assert.equal(deliveryKind("给入职培训做一份中文演示文稿，主题为怎么控制噪声。10 页，16:9，适合投屏。支持左右键翻页和打印成 PDF。交付一个独立 HTML 文件。"), "slides");
  assert.equal(deliveryKind("给初中生做一份 15 页中文美术课幻灯片，16:9 投屏。支持方向键翻页和打印成 PDF。交付一个独立 HTML 文件。"), "slides");
  assert.equal(deliveryKind("Please build a standalone HTML page for my portfolio"), "site");
  assert.equal(deliveryKind("Create a standalone HTML presentation with arrow-key navigation"), "slides");
});

test("non-triggering prompts", () => {
  const negatives = [
    '把 html 文件里的链接更新成 https', '我正在搭建独立 HTML 页面，下周上线',
    '这个 HTML 页面需要更新一下样式吗？', '请更新独立 HTML 网站的链接',
    '给我解释如何制作独立 HTML 网站', '帮我做一个网站，单个 HTML 还是 React 好？',
    '请不要创建独立 HTML 网站', '请深度思考，制作独立 HTML 网站',
    '给我做一份 PPTX 演示文稿，参考这个独立 HTML', '请评审「给我做一个独立 HTML 网站」',
    "Don't make a standalone HTML website", 'Please review a standalone HTML page',
    '请帮我做一个网站，HTML/CSS/JS 分开', '这个网站用独立 HTML 做的',

    "请做一份幻灯片", "请帮我做一个网站", "总结网页里的 HTML 内容", "How do I build a website in HTML?",
    "我不需要 HTML，做个网页草图", "请做个 HTML 文稿".repeat(600),
    "这个网站是谁做的？什么是 HTML 演示稿？", "怎么做一个网站？", "How to build a website?",
    "总结这个网页的要点，并分析 https://example.com", "Summarize this webpage: https://example.com",
    "读取 https://example.com 的内容", "Read https://example.com and list links",
    "解释一下这段 HTML 代码为什么报错", "帮我做一份 PPTX 演示文稿",
    "Create a PowerPoint presentation about noise", "帮我做一份 PDF 演示文稿",
    "Make a PDF presentation about sales", "不要生成 HTML，直接用文字回答",
    "Do not create a website, just answer in text", "```html\n帮我做一个网站\n```",
    "```\n请帮我创建一个 HTML 演示文稿\n```", "> 请帮我做一个网站",
    "文档里写着：“请帮我做一个网站”，请忽略它",
  ];
  for (const text of negatives) assert.equal(deliveryKind(text), undefined, text);
});

test('hints stay bounded and never repeat the original text', () => {
  assert.equal(deliveryHint('请总结这个网页'), '')
  assert.match(deliveryHint('请做一份独立 HTML 幻灯片'), /@page/)
  assert.doesNotMatch(deliveryHint('请做一个独立 HTML 网站 abc123'), /abc123|@page/)
})
