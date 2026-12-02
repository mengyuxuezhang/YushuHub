import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import express from 'express'
import mysql from 'mysql2/promise'
import { initDatabase } from '../db/schema.mjs'
import { initLikeAdminMediaSchema, LikeAdminMediaRepository } from '../repositories/likeadmin-media.mjs'
import { registerDigitalHumanMediaRoutes } from '../routes/digital-human-media.mjs'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { ModelCredentialVault } from './model-credentials.mjs'
import { ManagedLikeAdminMedia } from './managed-likeadmin-media.mjs'
import { ModelCapabilityService } from './model-capability-service.mjs'
import { PricingPlanService } from './pricing-plans.mjs'
import { PricingPlanRepository } from '../repositories/pricing-plans.mjs'
import { seedBuiltinLikeAdmin, seedBuiltinLikeAdminPricing } from './builtin-model-seeding.mjs'
import { likeAdminProviderId, legacyLikeAdminKeyScope } from './likeadmin-models.mjs'
import { migrateLikeAdminConfiguration } from './likeadmin-config-migration.mjs'
import { saveModelProviderKey } from './model-provider-keys.mjs'
import { BUILTIN_PROTOCOLS, ProtocolManifestRegistry } from './model-invoke/protocol-manifest.mjs'
import { updateLikeAdminProvider } from '../repositories/model-providers.mjs'

test('built-in LikeAdmin, real MySQL credits, HTTP media, tenant isolation and task restart', {
  skip: !process.env.TEST_LIKEADMIN_MYSQL_URL,
}, async () => {
  const dbUrl = new URL(process.env.TEST_LIKEADMIN_MYSQL_URL)
  assert(['127.0.0.1','localhost'].includes(dbUrl.hostname))
  const admin = await mysql.createConnection(dbUrl.href)
  const database = 'test_likeadmin_' + randomUUID().replaceAll('-','')
  const workspace = await mkdtemp(path.join(os.tmpdir(),'test-likeadmin-'))
  let pool, server
  try {
    await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4',[database])
    pool = await initDatabase({
      dbHost:dbUrl.hostname,dbPort:Number(dbUrl.port),dbUser:dbUrl.username,dbPassword:dbUrl.password,
      dbName:database,adminUser:'fixture',adminPassword:'fixture',safeUsername:x=>x,hashPassword:()=> 'fixture',
      publicUpdateBaseUrl:'https://example.invalid',defaultPlatformSettings:{systemName:'test',systemSubtitle:'test',loginTitle:'test',loginSubtitle:'test',primaryColor:'#123456',logoText:'test'},
      seedDefaultRoleTemplates:async()=>{},seedDefaultModelProviderData:async()=>{},
    })
    await initLikeAdminMediaSchema(pool)
    await initLikeAdminMediaSchema(pool)
    const [[org]] = await pool.query('SELECT id,legacy_owner_user_id FROM ai_organizations LIMIT 1')
    await seedBuiltinLikeAdmin(pool, org.id)
    await seedBuiltinLikeAdmin(pool, org.id)
    const provider = { id: likeAdminProviderId(org.id), organizationId: org.id }
    const vault = new ModelCredentialVault(path.join(workspace,'vault.key'))
    const previewSecret = key => key.slice(0, 4) + '…'
    const keyDeps = { db: () => pool, findModelProviderById: async () => provider,
      assertModelServiceRecordInScope: () => {}, voiceCredentialVault: vault, previewSecret,
      normalizeRecordStatus: status => status || 'enabled', normalizePositiveInt: value => value || 1 }
    const saveKey = input => saveModelProviderKey(keyDeps, provider.id, input, { id:org.legacy_owner_user_id || 'op' }, { organizationId:org.id })
    const capabilityService = new ModelCapabilityService(pool, new ProtocolManifestRegistry(BUILTIN_PROTOCOLS))
    const capabilities = await capabilityService.list({ organizationId:org.id })
    assert.equal(capabilities.length, 3)
    assert.equal(new Set(capabilities.map(item => item.upstreamAccountId)).size, 1)
    const pricingRepository = new PricingPlanRepository(pool)
    const pricing = new PricingPlanService(pricingRepository, { membershipCards: {
      findPackage:async id => id === 'qa-avatar-card'
        ? { id, name:'Avatar fixture', status:'enabled', unitPriceCny:0.008, package:{ name:'Avatar fixture',price:60,bonusPoints:7500 } }
        : { id, name:'Fixture', status:'enabled', unitPriceCny:1, package:{ name:'Fixture',price:100,bonusPoints:100 } },
    } })
    const alice = {id:'alice',organizationId:org.id,status:'enabled'}
    const second = {id:'bob',organizationId:org.id,status:'enabled'}
    for (const user of [alice,second]) await pool.query(
      'INSERT INTO ai_end_users (id,organization_id,username,display_name,password_hash,credit_balance) VALUES (?,?,?,?,?,?)',
      [user.id,user.organizationId,user.id,user.id,'fixture',100])
    const balance = async () => Number((await pool.query("SELECT credit_balance FROM ai_end_users WHERE id='alice'"))[0][0].credit_balance)
    setAuthDependencies({
      getEndUserByToken:async token=>token==='alice'?alice:token==='bob'?second:null,
    })
    const sampleImage = Buffer.from('89504e470d0a1a0a000000','hex')
    const sampleAudio = Buffer.from('ID3mock-audio')
    const drivingAudio = seconds => {
      const length = 16_000 * seconds
      const audio = Buffer.alloc(44 + length)
      audio.write('RIFF',0); audio.writeUInt32LE(audio.length-8,4)
      audio.write('WAVEfmt ',8); audio.writeUInt32LE(16,16)
      audio.writeUInt16LE(1,20); audio.writeUInt16LE(1,22)
      audio.writeUInt32LE(8_000,24); audio.writeUInt32LE(16_000,28)
      audio.writeUInt16LE(2,32); audio.writeUInt16LE(16,34)
      audio.write('data',36); audio.writeUInt32LE(length,40)
      return audio
    }
    const sampleVideo = Buffer.from('0000001866747970','hex')
    const official = 'https://api.likeadmin.cn'
    const reseller = 'https://reseller.example.net'
    const resellerKey = 'fixture.reseller-key'
    const submitOrigins = [], pollOrigins = []
    let submits = 0
    let outcome = 'running'
    let submitUnknown = false
    let cloneCalls = 0
    const synthesizedVoices = []
    const newService = () => new ManagedLikeAdminMedia({
      repository:new LikeAdminMediaRepository(pool),
      vault,
      artifactRoot:path.join(workspace,'artifacts'),
      providerFactory:({apiKey,origin,timeoutMs})=>{
        assert.equal(apiKey,origin === reseller ? resellerKey : 'sk-fixture-likeadmin')
        return {
          upload:async (_file,{name})=>`https://fixture.invalid/${name}`,
          cloneVoice:async()=>({voiceId:`upstream-voice-${++cloneCalls}`}),
          synthesize:async ({voiceId})=>{
            synthesizedVoices.push(voiceId)
            return {audioUrl:'https://fixture.invalid/speech.mp3'}
          },
          submitAvatar:async()=>{
            submits++
            submitOrigins.push({origin,timeoutMs})
            if (submitUnknown) throw Object.assign(new Error('connection closed'),{code:'LIKEADMIN_RESPONSE_UNAVAILABLE',outcomeUnknown:true})
            return {taskId:`task_fixture_${submits}`}
          },
          queryAvatar:async()=>{
            pollOrigins.push({origin,timeoutMs})
            return {status:outcome,videoUrl:'https://fixture.invalid/avatar.mp4'}
          },
        }
      },
      download:async url=>url.endsWith('mp4')?sampleVideo:sampleAudio,
    })
    const live = newService()
    const app = express()
    app.use(express.json())
    registerDigitalHumanMediaRoutes(app,{live})
    server=app.listen(0,'127.0.0.1')
    await new Promise(resolve=>server.once('listening',resolve))
    const base=`http://127.0.0.1:${server.address().port}/api/`
    const client=(route,settings={},token='alice')=>fetch(base+'client/digital-human'+route,{...settings,headers:{authorization:`Bearer ${token}`,...settings.headers}})
    const data=async response=>{
      const result=await response.json()
      assert.equal(response.status,200,JSON.stringify(result))
      assert.equal(result.success,true)
      return result.data
    }
    assert.deepEqual(await data(await client('')),{mode:'disabled',voices:[]})
    assert.equal((await fetch(base+'likeadmin-configuration')).status,404)
    const updateProvider = (baseUrl,timeoutMs) => updateLikeAdminProvider(pool,org.id,
      { id:provider.id, name:'LikeAdmin', baseUrl, status:'enabled', timeoutMs, sortOrder:120, notes:'' })
    const syntheticKey = 'sk-fixture-likeadmin'
    await pool.query(`CREATE TABLE ai_likeadmin_settings (organization_id VARCHAR(64) PRIMARY KEY, enabled BOOLEAN,
      secret_ciphertext TEXT, clone_points DECIMAL(20,6),speech_points DECIMAL(20,6),avatar_points DECIMAL(20,6))`)
    await pool.query('INSERT INTO ai_likeadmin_settings VALUES (?,1,?,11,2,5)', [
      org.id, await vault.seal(syntheticKey, legacyLikeAdminKeyScope(org.id)),
    ])
    await migrateLikeAdminConfiguration(pool, vault)
    await migrateLikeAdminConfiguration(pool, vault)
    await seedBuiltinLikeAdminPricing(pool, org.id)
    const [[migrated]] = await pool.query('SELECT api_key,id,secret_ciphertext,provider_model_id FROM ai_model_provider_keys WHERE provider_id=?', [provider.id])
    assert.equal(migrated.api_key, '')
    assert.equal(migrated.provider_model_id, '')
    assert.doesNotMatch(migrated.secret_ciphertext,/fixture-likeadmin/)
    assert.equal((await pool.query('SELECT secret_ciphertext FROM ai_likeadmin_settings'))[0][0].secret_ciphertext, '')
    assert.deepEqual((await data(await client(''))).prices, {clone:11,speech:2,avatar:5})
    await updateProvider(official + '/api/v1/',45_000)
    assert.equal((await data(await client(''))).mode,'live')
    await assert.rejects(saveKey({key:syntheticKey}), /编辑现有/)
    await assert.rejects(saveKey({id:migrated.id,key:syntheticKey}), /确认/)
    await assert.rejects(saveKey({id:migrated.id,providerModelId:capabilities[0].providerModelId}), /所有模型通用/)
    await saveKey({id:migrated.id,status:'disabled'})
    assert.equal((await data(await client(''))).mode,'disabled')
    await saveKey({id:migrated.id,key:syntheticKey,confirmKeyReplacement:true})
    const saveAvatarPlan = (capability, salePriceCny) => pricing.save({
      capabilityId:capability.id, taskType:capability.taskType, status:'enabled',
      components:[{meter:'audio_seconds',phase:'request',pricingCardId:'qa-avatar-card',costAmount:0.020,salePriceCny}],
    }, org.id, 'op')
    const avatarCapability = capabilities.find(item => item.protocolAdapter === 'likeadmin.image_human')
    for (const capability of capabilities) {
      if (capability === avatarCapability) continue
      const salePriceCny = { 'likeadmin.clone_voice':11, 'likeadmin.tts':2 }[capability.protocolAdapter]
      const plan = await pricing.save({ capabilityId:capability.id, taskType:capability.taskType, status:'enabled',
        components:[{meter:'request',phase:'request',pricingCardId:'qa-card',salePriceCny}] }, org.id, 'op')
      assert.equal(plan.components[0].salePoints, salePriceCny)
    }
    const avatarPlan = await saveAvatarPlan(avatarCapability, 0.024)
    assert.equal(avatarPlan.components[0].unitSize, 1)
    assert.equal(avatarPlan.components[0].salePoints, 3)
    const [audioPlans] = await pool.query("SELECT id FROM ai_model_pricing_plans WHERE organization_id=? AND task_type='speech_synthesis'", [org.id])
    for (const { id } of audioPlans) await pricingRepository.setStatus(id, 'disabled', org.id)
    assert.deepEqual(await data(await client('?avatarPricing=duration')), {mode:'disabled',voices:[]})
    const avatarOnly = await data(await client('?avatarPricing=duration-v2'))
    assert.deepEqual(avatarOnly, {mode:'live',voices:[],prices:{},avatarPricing:{pointsPerSecond:3,minSeconds:0.5,maxSeconds:30}})
    for (const { id } of audioPlans) await pricingRepository.setStatus(id, 'enabled', org.id)
    assert.equal((await data(await client(''))).prices, undefined)
    const durationStatus = await data(await client('?avatarPricing=duration'))
    assert.deepEqual(durationStatus.prices, {clone:11,speech:2})
    assert.deepEqual(durationStatus.avatarPricing, {pointsPerSecond:3,minSeconds:0.5,maxSeconds:30})

    const cloneId=randomUUID()
    const cloneForm = (id, name) => {
      const form = new FormData()
      for (const [key,value] of Object.entries({id,name,consent:'true',confirmedPoints:'11'})) form.set(key,value)
      form.set('audio',new Blob([sampleAudio]),'sample.mp3')
      return form
    }
    const clone=cloneForm(cloneId,'我的音色')
    const voice=await data(await client('/clone',{method:'POST',body:clone}))
    assert.equal(voice.id,cloneId)
    await data(await client('/clone',{method:'POST',body:clone}))
    assert.equal(cloneCalls,1)
    assert.equal(await balance(),89)
    assert.deepEqual(await newService().repository.voices(alice),[voice])
    assert.deepEqual((await data(await client('',{},'bob'))).voices,[])
    const bobCloneId = randomUUID()
    const bobVoice = await data(await client('/clone',{method:'POST',body:cloneForm(bobCloneId,'Bob 的专属音色')},'bob'))
    assert.deepEqual((await data(await client(''))).voices,[voice])
    assert.deepEqual((await data(await client('',{},'bob'))).voices,[bobVoice])
    const speechId=randomUUID()
    const speech=(voiceId=voice.id, id=speechId, token='alice', confirmedPoints=2)=>client('/speech',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({id,voiceId,text:'欢迎',speed:1,confirmedPoints})},token)
    assert.equal((await speech(bobVoice.id,randomUUID())).status,404)
    assert.equal((await speech(voice.id,randomUUID(),'bob')).status,404)
    assert.equal((await speech(voice.id,randomUUID(),'alice',1)).status,409)
    assert.deepEqual(Buffer.from(await (await speech()).arrayBuffer()),sampleAudio)
    assert.deepEqual(Buffer.from(await (await speech()).arrayBuffer()),sampleAudio)
    const bobSpeechId = randomUUID()
    assert.deepEqual(Buffer.from(await (await speech(bobVoice.id,bobSpeechId,'bob')).arrayBuffer()),sampleAudio)
    assert.deepEqual(synthesizedVoices,['upstream-voice-1','upstream-voice-2'])
    const [[bobBalance]] = await pool.query("SELECT credit_balance FROM ai_end_users WHERE id='bob'")
    assert.equal(Number(bobBalance.credit_balance),87)
    assert.equal(await balance(),87)

    const projectId=randomUUID()
    const avatar=async (id,points='4.5',seconds=1.5, durationPricing=true)=>{
      const form=new FormData()
      for(const [key,value] of Object.entries({id,projectId,consent:'true',confirmedPoints:points})) form.set(key,value)
      if (durationPricing) form.set('confirmedMeter','audio_seconds')
      form.set('image',new Blob([sampleImage]),'portrait.png')
      form.set('audio',new Blob([drivingAudio(seconds)]),'speech.wav')
      return client('/avatar',{method:'POST',body:form})
    }
    const quoteAvatar=(seconds,token='alice')=>{
      const form=new FormData()
      form.set('audio',new Blob([drivingAudio(seconds)]),'speech.wav')
      return client('/avatar/quote',{method:'POST',body:form},token)
    }
    assert.equal((await quoteAvatar(1.5,'unauthenticated')).status,401)
    assert.equal((await quoteAvatar(0.25)).status,400)
    assert.deepEqual(await data(await quoteAvatar(1.5)), {points:4.5,durationSec:1.5})
    assert.deepEqual(await data(await quoteAvatar(2.5)), {points:7.5,durationSec:2.5})
    assert.equal(await balance(),87)
    assert.equal(submits,0)
    const avatarId=randomUUID()
    assert.equal((await avatar(randomUUID(),'1')).status,409)
    assert.equal((await avatar(randomUUID(),'4.5',2.5)).status,409)
    assert.equal((await avatar(randomUUID(),'4.5',1.5,false)).status,409)
    await saveAvatarPlan(avatarCapability, 0.032)
    assert.equal((await avatar(avatarId)).status,409)
    await saveAvatarPlan(avatarCapability, 0.024)
    const duplicates=await Promise.all([avatar(avatarId),avatar(avatarId)])
    for(const response of duplicates) assert(['submitting','running'].includes((await data(response)).state))
    assert.equal(submits,1)
    assert.equal(await balance(),82.5)
    assert.equal((await client('/avatar/'+avatarId,{},'bob')).status,404)
    assert.deepEqual(await data(await client('/projects/'+projectId,{},'bob')),[])
    assert.deepEqual(submitOrigins,[{origin:official,timeoutMs:45_000}])
    await updateProvider(reseller + '/api/v1',22_000)
    assert.equal((await data(await client(''))).mode,'disabled')
    const switchedKey = await saveKey({id:migrated.id,key:resellerKey,confirmKeyReplacement:true})
    assert.equal(switchedKey.keyPreview,'••••-key')
    assert.deepEqual((await data(await client(''))).voices,[])
    const oldVoiceResponse = await client('/speech',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({id:randomUUID(),voiceId:voice.id,text:'欢迎',speed:1})})
    assert.equal(oldVoiceResponse.status,404)
    assert.equal(await balance(),82.5)
    const restarted=newService()
    await restarted.poll()
    outcome='completed'
    await pool.query("UPDATE ai_likeadmin_tasks SET next_poll_at=NOW() WHERE state='running'")
    await Promise.all([restarted.poll(),newService().poll()])
    const success=(await data(await client('/projects/'+projectId)))[0]
    assert.equal(success.state,'completed')
    assert.deepEqual(pollOrigins,[{origin:official,timeoutMs:45_000},{origin:official,timeoutMs:45_000}])
    assert.match(success.audioAssetId,/^[a-f0-9]{64}$/)
    assert.deepEqual(Buffer.from(await (await client('/avatar/'+avatarId)).arrayBuffer()),sampleVideo)
    assert.equal(await balance(),82.5)

    outcome='failed'
    const failedId=randomUUID()
    await data(await avatar(failedId,'7.5',2.5))
    assert.equal(await balance(),75)
    await restarted.poll()
    assert.deepEqual(submitOrigins.at(-1),{origin:reseller,timeoutMs:22_000})
    assert.deepEqual(pollOrigins.at(-1),{origin:reseller,timeoutMs:22_000})
    assert.equal((await restarted.repository.task(alice,failedId)).state,'failed')
    assert.equal(await balance(),82.5)
    submitUnknown=true
    const unknownId=randomUUID()
    assert.equal((await data(await avatar(unknownId))).state,'outcome_unknown')
    const calls=submits
    assert.equal((await data(await avatar(unknownId))).state,'outcome_unknown')
    assert.equal(submits,calls)
    assert.equal(await balance(),78)
    const [ledger]=await pool.query("SELECT request_id,points_delta,provider_key_id,pricing_rule_id,vendor_cost,sale_cny FROM ai_credit_ledger WHERE billing_type='likeadmin_media'")
    assert.deepEqual(new Map(ledger.map(row=>[row.request_id,Number(row.points_delta)])),new Map([[cloneId,-11],[speechId,-2],[avatarId,-4.5],[bobCloneId,-11],[bobSpeechId,-2]]))
    assert(ledger.every(row => row.provider_key_id === migrated.id))
    const avatarLedger = ledger.find(row => row.request_id === avatarId)
    assert.equal(avatarLedger.pricing_rule_id, avatarPlan.id)
    assert.equal(Number(avatarLedger.sale_cny),0.036)
    assert.equal(avatarLedger.vendor_cost.cny,0.030)
    assert.equal(avatarLedger.vendor_cost.lines[0].quantity,1.5)
    const [[keyUsage]] = await pool.query('SELECT success_count,failure_count FROM ai_model_provider_keys WHERE id=?',[migrated.id])
    assert.deepEqual([Number(keyUsage.success_count),Number(keyUsage.failure_count)],[5,1])
    await updateProvider(official,45_000)
    await saveKey({id:migrated.id,key:syntheticKey,confirmKeyReplacement:true})
    assert.deepEqual((await data(await client(''))).voices,[voice])

    const speechCapability = capabilities.find(item => item.protocolAdapter === 'likeadmin.tts')
    const meteredPlan = await pricing.save({
      capabilityId:speechCapability.id, taskType:'speech_synthesis', status:'enabled',
      components:[{meter:'billable_characters',phase:'request',costAmount:0.5,salePriceCny:0.6}],
    }, org.id, 'op')
    assert.equal(meteredPlan.components[0].builtinUnitPriceCny,0.01)
    assert.equal((await data(await client('?avatarPricing=duration-v2'))).prices.speech,30)
    const meteredId = randomUUID()
    assert.equal((await speech(voice.id,meteredId,'alice',2)).status,409)
    assert.equal((await speech(voice.id,meteredId,'alice',30)).status,200)
    assert.equal((await speech(voice.id,meteredId,'alice',30)).status,200)
    assert.equal(await balance(),77.88)
    assert.deepEqual(synthesizedVoices,['upstream-voice-1','upstream-voice-2','upstream-voice-1'])
    const [meteredRows] = await pool.query('SELECT sale_cny,vendor_cost FROM ai_credit_ledger WHERE request_id=?', [meteredId])
    assert.equal(meteredRows.length,1)
    assert.equal(Number(meteredRows[0].sale_cny),0.0012)
    assert.equal(meteredRows[0].vendor_cost.cny,0.001)
    assert.equal(meteredRows[0].vendor_cost.lines[0].quantity,2)

    const downstreamOrg = 'downstream-fixture'
    await pool.query("INSERT INTO ai_organizations (id,name,root_organization_id,runtime_owner_organization_id,external_id) VALUES (?,'Agent fixture',?,?,?)",
      [downstreamOrg,downstreamOrg,downstreamOrg,downstreamOrg])
    await seedBuiltinLikeAdmin(pool, downstreamOrg)
    await Promise.all([seedBuiltinLikeAdminPricing(pool, downstreamOrg),seedBuiltinLikeAdminPricing(pool, downstreamOrg)])
    const seeded = await pricingRepository.list({ organizationId:downstreamOrg })
    assert.equal(seeded.length,3)
    assert(seeded.every(plan => plan.isProtected && plan.status === 'enabled' && plan.components.length === 1))
    assert.deepEqual(Object.fromEntries(seeded.map(plan => {
      const { meter, unitSize, costAmount, salePriceCny, salePoints } = plan.components[0]
      return [plan.modelId,[meter,unitSize,costAmount,salePriceCny,salePoints]]
    })), {
      'likeadmin.clone_voice':['request',1,2,2.4,240],
      'likeadmin.tts':['billable_characters',1000,0.5,0.6,60],
      'likeadmin.image_human':['audio_seconds',1,0.02,0.024,2.4],
    })
    const seededSpeech = seeded.find(plan => plan.modelId === 'likeadmin.tts')
    assert.equal(await pricingRepository.find(seededSpeech.id, org.id),null)
    assert.equal((await pricingRepository.setStatus(seededSpeech.id,'disabled',downstreamOrg)).status,'disabled')
    await assert.rejects(pricingRepository.delete(seededSpeech.id,downstreamOrg),/不允许删除/)
    await seedBuiltinLikeAdminPricing(pool, downstreamOrg)
    assert.equal((await pricingRepository.find(seededSpeech.id,downstreamOrg)).status,'disabled')
    assert.equal((await pricingRepository.setStatus(seededSpeech.id,'enabled',downstreamOrg)).status,'enabled')
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve))
    await pool?.end()
    await admin.query('DROP DATABASE IF EXISTS ??',[database])
    await admin.end()
    await rm(workspace,{recursive:true,force:true})
  }
})
