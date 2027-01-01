import test from 'node:test'
import assert from 'node:assert/strict'
import { target, PublicHtmlJobs } from '../src/public-html.js'

test('public deployment requests include URL-prefixed generation and corrections',()=>{
  for (const text of [
    'https://www.infoq.cn/article/example?utm_source=chatgpt.com分析并总结成精美的html部署后给我',
    '我希望部署到网上，不是空间','不要放到空间，部署到公网','帮我发布到 ship.page',
    'Deploy this HTML page publicly','把这个页面上线',
  ]) assert.equal(target(text),'ship',text)
  for (const text of ['做成 HTML 放在空间','部署到空间','不要部署到网上','只给 HTML 代码，不要发布',
    '如何部署到 ship.page','文档说“部署到网上”','把这个HTML部署到Vercel','将后端服务部署到测试环境'])
    assert.notEqual(target(text),'ship',text)
})

test('publication is bound to one job and one file, never publishes by itself',()=>{
  const jobs=new PublicHtmlJobs()
  const event={type:'chat',sender:'user',id:'e',timestamp:1,messageType:'text',jobId:'j',content:'部署到网上'} as const
  jobs.observe('a',event)
  assert.ok(jobs.blocks('a','j','space_create'))
  assert.ok(!jobs.blocks('a','other','space_create'))
  assert.ok(!jobs.blocks('b','j','space_create'))
  jobs.observe('a',{...event,sender:'assistant',content:'[预览](demo.html)'})
  assert.equal(jobs.finish('a','j',true),'demo.html')
  assert.equal(jobs.finish('a','j',true),undefined)
  jobs.observe('a',event)
  jobs.observe('a',{...event,sender:'assistant',content:'[预览](demo.html)'})
  jobs.observe('a',{...event,steer:true,content:'取消发布'})
  assert.equal(jobs.finish('a','j',true),undefined)
  for (const content of ['[a](../a.html)','[a](https://host/a.html)','[a](a.html) [b](b.html)']){
    jobs.observe('a',event)
    jobs.observe('a',{...event,sender:'assistant',content})
    assert.equal(jobs.finish('a','j',true),undefined)
  }
})
