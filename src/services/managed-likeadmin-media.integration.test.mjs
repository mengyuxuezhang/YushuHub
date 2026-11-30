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
    const [[org]] = await pool.query('SELECT id FROM ai_organizations LIMIT 1')
    const alice = {id:'alice',organizationId:org.id,status:'enabled'}
    const second = {id:'bob',organizationId:org.id,status:'enabled'}
    for (const user of [alice,second]) await pool.query(
      'INSERT INTO ai_end_users (id,organization_id,username,display_name,password_hash,credit_balance) VALUES (?,?,?,?,?,?)',
      [user.id,user.organizationId,user.id,user.id,'fixture',100])
    const balance = async () => Number((await pool.query("SELECT credit_balance FROM ai_end_users WHERE id='alice'"))[0][0].credit_balance)
    let adminPermissions = ['model_keys.manage','pricing_rules.manage']
    setAuthDependencies({
      getUserBySession:async req=>req.get('x-test-admin') ? {id:'op',role:'agent',organizationContext:{organizationId:org.id}} : null,
      getEffectivePermissionKeys:async()=>adminPermissions, permissionByKey:key=>({name:key}),
      getEndUserByToken:async token=>token==='alice'?alice:token==='bob'?second:null,
    })
    const sampleImage = Buffer.from('89504e470d0a1a0a000000','hex')
    const sampleAudio = Buffer.from('ID3mock-audio')
    const drivingAudio = Buffer.alloc(44 + 16_000)
    drivingAudio.write('RIFF',0); drivingAudio.writeUInt32LE(drivingAudio.length-8,4)
    drivingAudio.write('WAVEfmt ',8); drivingAudio.writeUInt32LE(16,16)
    drivingAudio.writeUInt16LE(1,20); drivingAudio.writeUInt16LE(1,22)
    drivingAudio.writeUInt32LE(8_000,24); drivingAudio.writeUInt32LE(16_000,28)
    drivingAudio.writeUInt16LE(2,32); drivingAudio.writeUInt16LE(16,34)
    drivingAudio.write('data',36); drivingAudio.writeUInt32LE(16_000,40)
    const sampleVideo = Buffer.from('0000001866747970','hex')
    let submits = 0
    let outcome = 'running'
    let submitUnknown = false
    let cloneCalls = 0
    const newService = () => new ManagedLikeAdminMedia({
      repository:new LikeAdminMediaRepository(pool),
      vault:new ModelCredentialVault(path.join(workspace,'vault.key')),
      artifactRoot:path.join(workspace,'artifacts'),
      providerFactory:({apiKey})=>{
        assert.equal(apiKey,'sk-fixture-likeadmin')
        return {
          upload:async (_file,{name})=>`https://fixture.invalid/${name}`,
          cloneVoice:async()=>{ cloneCalls++; return {voiceId:'upstream-voice'} },
          synthesize:async ({voiceId})=>{assert.equal(voiceId,'upstream-voice');return {audioUrl:'https://fixture.invalid/speech.mp3'}},
          submitAvatar:async()=>{
            submits++
            if (submitUnknown) throw Object.assign(new Error('connection closed'),{code:'LIKEADMIN_RESPONSE_UNAVAILABLE',outcomeUnknown:true})
            return {taskId:`task_fixture_${submits}`}
          },
          queryAvatar:async()=>({status:outcome,videoUrl:'https://fixture.invalid/avatar.mp4'}),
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
    const saveConfig=body=>fetch(base+'likeadmin-configuration',{method:'POST',headers:{'x-test-admin':'1','content-type':'application/json'},body:JSON.stringify(body)})
    assert.deepEqual(await data(await client('')),{mode:'disabled',voices:[]})
    assert.equal((await fetch(base+'likeadmin-configuration')).status,401)
    adminPermissions=['model_keys.manage']
    assert.equal((await saveConfig({enabled:true,key:'sk-fixture-likeadmin',clone:11,speech:2,avatar:5})).status,403)
    adminPermissions.push('pricing_rules.manage')
    assert.deepEqual(await data(await saveConfig({enabled:true,key:'sk-fixture-likeadmin',clone:11,speech:2,avatar:5})),
      {enabled:true,configured:true,clone:11,speech:2,avatar:5})
    const [[stored]] = await pool.query('SELECT secret_ciphertext FROM ai_likeadmin_settings')
    assert.doesNotMatch(stored.secret_ciphertext,/fixture-likeadmin/)
    assert.equal((await data(await saveConfig({enabled:true,clone:11,speech:2,avatar:5}))).configured,true)

    const cloneId=randomUUID()
    const clone=new FormData()
    for(const [key,value] of Object.entries({id:cloneId,name:'我的音色',consent:'true',confirmedPoints:'11'})) clone.set(key,value)
    clone.set('audio',new Blob([sampleAudio]),'sample.mp3')
    const voice=await data(await client('/clone',{method:'POST',body:clone}))
    assert.equal(voice.id,cloneId)
    await data(await client('/clone',{method:'POST',body:clone}))
    assert.equal(cloneCalls,1)
    assert.equal(await balance(),89)
    assert.deepEqual(await newService().repository.voices(alice),[voice])
    assert.deepEqual((await data(await client('',{},'bob'))).voices,[])
    const speechId=randomUUID()
    const speech=()=>client('/speech',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({id:speechId,voiceId:voice.id,text:'欢迎',speed:1})})
    assert.deepEqual(Buffer.from(await (await speech()).arrayBuffer()),sampleAudio)
    assert.deepEqual(Buffer.from(await (await speech()).arrayBuffer()),sampleAudio)
    assert.equal(await balance(),87)

    const projectId=randomUUID()
    const avatar=async (id,points='5')=>{
      const form=new FormData()
      for(const [key,value] of Object.entries({id,projectId,consent:'true',confirmedPoints:points})) form.set(key,value)
      form.set('image',new Blob([sampleImage]),'portrait.png')
      form.set('audio',new Blob([drivingAudio]),'speech.wav')
      return client('/avatar',{method:'POST',body:form})
    }
    const avatarId=randomUUID()
    assert.equal((await avatar(randomUUID(),'1')).status,409)
    const duplicates=await Promise.all([avatar(avatarId),avatar(avatarId)])
    for(const response of duplicates) assert(['submitting','running'].includes((await data(response)).state))
    assert.equal(submits,1)
    assert.equal(await balance(),82)
    assert.equal((await client('/avatar/'+avatarId,{},'bob')).status,404)
    assert.deepEqual(await data(await client('/projects/'+projectId,{},'bob')),[])
    const restarted=newService()
    await restarted.poll()
    outcome='completed'
    await pool.query("UPDATE ai_likeadmin_tasks SET next_poll_at=NOW() WHERE state='running'")
    await Promise.all([restarted.poll(),newService().poll()])
    const success=(await data(await client('/projects/'+projectId)))[0]
    assert.equal(success.state,'completed')
    assert.match(success.audioAssetId,/^[a-f0-9]{64}$/)
    assert.deepEqual(Buffer.from(await (await client('/avatar/'+avatarId)).arrayBuffer()),sampleVideo)
    assert.equal(await balance(),82)

    outcome='failed'
    const failedId=randomUUID()
    await data(await avatar(failedId))
    assert.equal(await balance(),77)
    await restarted.poll()
    assert.equal((await restarted.repository.task(alice,failedId)).state,'failed')
    assert.equal(await balance(),82)
    submitUnknown=true
    const unknownId=randomUUID()
    assert.equal((await data(await avatar(unknownId))).state,'outcome_unknown')
    const calls=submits
    assert.equal((await data(await avatar(unknownId))).state,'outcome_unknown')
    assert.equal(submits,calls)
    assert.equal(await balance(),77)
    const [ledger]=await pool.query("SELECT request_id,points_delta FROM ai_credit_ledger WHERE billing_type='likeadmin_media'")
    assert.deepEqual(new Map(ledger.map(row=>[row.request_id,Number(row.points_delta)])),new Map([[cloneId,-11],[speechId,-2],[avatarId,-5]]))
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve))
    await pool?.end()
    await admin.query('DROP DATABASE IF EXISTS ??',[database])
    await admin.end()
    await rm(workspace,{recursive:true,force:true})
  }
})
