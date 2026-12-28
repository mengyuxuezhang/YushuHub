import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import http from 'node:http'
import express from 'express'
import { registerClientApiRoutes } from './client-api.mjs'
import { setAuthDependencies } from '../middleware/auth.mjs'

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const listen=server=>new Promise(r=>server.listen(0,'127.0.0.1',()=>r(`http://127.0.0.1:${server.address().port}`)))
async function fixture(t, finishProvider) {
  const counts={deduct:0,success:0,failure:0,failedUsage:0,active:0}
  const settlements=[]
  const provider=http.createServer(async(req,res)=>{
    for await(const _ of req) {}
    counts.active++
    res.on('close',()=>{counts.active--})
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.write('data: {"id":"synthetic","choices":[{"delta":{"content":"hello"}}]}\n\n')
    finishProvider?.(res,req.headers)
    // Intentionally no more output: cancellation or idle timeout must stop this request.
  })
  const providerUrl=await listen(provider)
  setAuthDependencies({getEndUserByToken:async()=>({id:'stream-test',creditBalance:100,status:'enabled'})})
  const app=express();app.use(express.json())
  registerClientApiRoutes(app,{
    resolveModelProxyContext:async()=>({provider:{id:'local',name:'Synthetic',baseUrl:providerUrl},model:{modelId:'text',modelType:'text'},key:{id:'key',apiKey:'synthetic'},pricingRule:{}}),
    assertClientModelRequestAllowed:async()=>{},deductCreditsForLocalUsage:async(_user,_context,usage,requestId,options)=>{
      counts.deduct++
      settlements.push({usage,requestId,deductStatus:options.deductStatus,
        ...(_context.clientRequestId && { clientRequestId: _context.clientRequestId })})
    },
    recordModelKeySuccess:async()=>{counts.success++},recordModelKeyFailure:async()=>{counts.failure++},
    recordModelKeyUsageFailure:async()=>{counts.failedUsage++},
  })
  const admin=http.createServer(app),base=await listen(admin)
  t.after(async()=>{admin.closeAllConnections();provider.closeAllConnections();await Promise.all([new Promise(r=>admin.close(r)),new Promise(r=>provider.close(r))])})
  const request=(signal,headers)=>fetch(base+'/api/client/model/v1/chat/completions',{method:'POST',signal,headers:{Authorization:'Bearer synthetic','content-type':'application/json',...headers},body:JSON.stringify({model:'text',stream:true})})
  return {request,counts,settlements}
}

const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
const usageEvent = `data: ${JSON.stringify({ id: 'synthetic', usage })}\n\n`

test('a client that stops reading at DONE still settles reported usage before upstream HTTP EOF',async(t)=>{
  const {request,counts,settlements}=await fixture(t,res=>{
    res.write(usageEvent)
    res.write('data: [DONE]\n\n')
    // Provider leaves the HTTP response open after the protocol terminator.
  })
  const controller=new AbortController()
  const response=await request(controller.signal),reader=response.body.getReader()
  let received=''
  while(!received.includes('data: [DONE]\n\n')) {
    const chunk=await reader.read()
    assert.equal(chunk.done,false)
    received+=Buffer.from(chunk.value).toString()
  }
  controller.abort()
  await reader.cancel().catch(()=>{})
  for(let i=0;i<60&&(counts.active||!counts.success);i++)await sleep(10)
  assert.equal(counts.active,0)
  assert.equal(counts.success,1)
  assert.equal(counts.failure,0)
  assert.equal(counts.failedUsage,0)
  assert.deepEqual(settlements,[{usage,requestId:'synthetic',deductStatus:undefined}])
})

test('stream settlement keeps independent desktop and provider request IDs', async t => {
  const clientRequestId = '309bb75c-67c3-471c-9004-1aa56302dfea'
  const {request, settlements} = await fixture(t, (res, headers) => {
    assert.equal(headers['x-request-id'], undefined)
    res.write(usageEvent + 'data: [DONE]\n\n')
  })
  await (await request(AbortSignal.timeout(2500), {'x-request-id':clientRequestId})).text()
  for(let i=0;i<60&&!settlements.length;i++)await sleep(10)
  assert.deepEqual(settlements,[{usage,requestId:'synthetic',clientRequestId,deductStatus:undefined}])
})

test('a terminal stream without usage records the existing missing-usage outcome',async(t)=>{
  const {request,counts,settlements}=await fixture(t,res=>res.write('data: [DONE]\n\n'))
  const response=await request(AbortSignal.timeout(2500))
  assert.match(await response.text(),/\[DONE\]/)
  for(let i=0;i<60&&(counts.active||!counts.success);i++)await sleep(10)
  assert.equal(counts.success,1)
  assert.deepEqual(settlements,[{usage:{},requestId:'synthetic',deductStatus:'missing_usage'}])
})

test('the signed terminal event survives split CRLF and settles before transport EOF',async(t)=>{
  const keys=generateKeyPairSync('ed25519')
  const headers={'x-okpa-proof-nonce':'A'.repeat(43),'x-okpa-request-hash':'0'.repeat(64)}
  const {request,counts,settlements}=await fixture(t,(res,forwarded)=>{
    const header=Buffer.from(JSON.stringify({alg:'EdDSA',typ:'OKPA-RESPONSE',kid:'fixture'})).toString('base64url')
    const payload=Buffer.from(JSON.stringify({v:1,nonce:forwarded['x-okpa-proof-nonce'],requestHash:forwarded['x-okpa-request-hash'],final:true,data:Buffer.from('[DONE]').toString('base64url')})).toString('base64url')
    const signed=`${header}.${payload}`
    const proof=`${signed}.${sign(null,Buffer.from(signed),keys.privateKey).toString('base64url')}`
    res.write(usageEvent)
    res.write(`data: ${JSON.stringify({okpa_proof:proof})}\r\n\r`)
    setTimeout(()=>res.write('\n'),15)
  })
  const response=await request(AbortSignal.timeout(2500),headers)
  assert.match(await response.text(),/"okpa_proof"/)
  for(let i=0;i<60&&(counts.active||!counts.success);i++)await sleep(10)
  assert.equal(counts.success,1)
  assert.deepEqual(settlements,[{usage,requestId:'synthetic',deductStatus:undefined}])
})

test('an upstream that closes normally still settles usage once',async(t)=>{
  const {request,counts,settlements}=await fixture(t,res=>res.end(usageEvent))
  const response=await request()
  assert.match(await response.text(),/"total_tokens":7/)
  for(let i=0;i<60&&!counts.success;i++)await sleep(10)
  assert.equal(counts.success,1)
  assert.deepEqual(settlements,[{usage,requestId:'synthetic',deductStatus:undefined}])
})
test('real HTTP disconnect cancels provider stream without deducting or penalizing the Key',async(t)=>{
  const {request,counts}=await fixture(t),controller=new AbortController()
  const response=await request(controller.signal),reader=response.body.getReader()
  assert.equal((await reader.read()).done,false);controller.abort()
  await reader.cancel().catch(()=>{})
  for(let i=0;i<60&&counts.active;i++)await sleep(10)
  assert.equal(counts.active,0);assert.equal(counts.failure,0);assert.equal(counts.deduct,0);assert.equal(counts.failedUsage,0)
})
test('a correlated cancellation closes the request with no debit or provider penalty', async t => {
  const {request,counts}=await fixture(t), controller=new AbortController()
  const response=await request(controller.signal, {'x-request-id':'309bb75c-67c3-471c-9004-1aa56302dfea'})
  const reader=response.body.getReader()
  await reader.read()
  controller.abort()
  await reader.cancel().catch(()=>{})
  for(let i=0;i<60&&!counts.failedUsage;i++)await sleep(10)
  assert.equal(counts.failure,0)
  assert.equal(counts.deduct,0)
  assert.equal(counts.failedUsage,1)
})

test('real provider idle stream terminates without a success charge',async(t)=>{
  const previous=process.env.AI_MODEL_STREAM_IDLE_TIMEOUT_MS
  process.env.AI_MODEL_STREAM_IDLE_TIMEOUT_MS='80'
  t.after(()=>{if(previous===undefined)delete process.env.AI_MODEL_STREAM_IDLE_TIMEOUT_MS;else process.env.AI_MODEL_STREAM_IDLE_TIMEOUT_MS=previous})
  const {request,counts}=await fixture(t)
  const response=await request(),body=await response.text()
  assert(!body.includes('[DONE]'))
  for(let i=0;i<60&&counts.active;i++)await sleep(10)
  assert.equal(counts.active,0);assert.equal(counts.deduct,0);assert.equal(counts.success,0)
  assert.equal(counts.failure,1);assert.equal(counts.failedUsage,1)
})
