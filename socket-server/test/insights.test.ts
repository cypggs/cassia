import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Insights } from '../src/insights.js'
import { compare, partition, stats } from '../../shared/src/insights.js'

test('Insights charges overlapping tool and approval spans only once', () => {
  const {times,gap} = partition([{lane:'tool',at:1,end:8},{lane:'tool',at:4,end:10},{lane:'approval',at:5,end:8}],14)
  assert.equal(times.tool,6)
  assert.equal(times.approval,3)
  assert.equal(times.other,5)
  assert.equal(gap,4)
})

test('Insights preserves scope, detects error retries, redacts data and separates evaluation from completion', () => {
  let now = 0
  const x = new Insights(':memory:','mock','build','dev',false,()=>now)
  const rows = () => {
    const r = x.request('a',{op:'list'})
    assert.ok(r.ok && r.rows)
    return r.rows
  }
  x.begin('a','s','side')
  assert.equal(rows().length,0)
  x.request('a',{op:'enable',enabled:true})
  x.begin('a','s','side')
  x.ready('s')
  now = 15100
  for (const actionId of ['one','two']) {
    for (const status of ['running','running','error'] as const) {
      x.observe('s',{id:'e',timestamp:now++,actionId,type:'toolUsed',tool:'terminal',status,
        message:{action:'bash',param:'PRIVATE'},detail:{terminal:{action:'execute',shellId:'main',
          command:'PRIVATE',outputType:'append',output:['PRIVATE'],finished:false}}})
    }
  }
  for(let n=0;n<2;n++) x.observe('s',{id:'u',timestamp:now,type:'usageReport',input:10,output:5,cacheRead:6,cacheWrite:0,costUsd:0})
  x.finish('s','ended')
  const [r] = rows()
  assert.equal(r.tools,2)
  assert.equal(r.retries,1)
  assert.equal(r.usage?.usd,undefined)
  assert.equal(stats([r]).tokens,21)
  assert.equal(stats([r]).judged,0)
  for(const issue of ['empty','stalled','retry'] as const) assert.ok(r.issues.includes(issue))
  assert.doesNotMatch(JSON.stringify(x.request('a',{op:'trace',id:r.id})), /PRIVATE/)
  assert.equal(x.request('b',{op:'trace',id:r.id}).ok,false)
  assert.equal(x.request('b',{op:'grade',id:r.id,verdict:'pass'}).ok,false)
  assert.equal(x.query('a','s',{op:'clear'})?.ok,false)
  x.request('a',{op:'grade',id:r.id,verdict:'fail'})
  x.request('a',{op:'grade',id:r.id,cohort:'B'})
  assert.equal(compare(rows()).B.judged,1)
  assert.equal(compare(rows()).B.passed,0)
  x.forget('a','s')
  assert.equal(rows().length,0)
  x.dispose()
})
