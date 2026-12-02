import test from 'node:test';
import assert from 'node:assert/strict';
import {constants,createDecipheriv,generateKeyPairSync,privateDecrypt,randomBytes} from 'node:crypto';
import {existsSync,lstatSync,mkdtempSync,mkdirSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {initializeAliyunShowcase} from '../tools/initialize-aliyun-showcase.mjs';
import {openDb,verifyPassword} from '../src/db.mjs';

const pair=generateKeyPairSync('rsa',{modulusLength:3072});
function fixture(fn){
  const dir=mkdtempSync(join(tmpdir(),'bsr-aliyun-course-'));
  mkdirSync(join(dir,'data'),{mode:0o700});mkdirSync(join(dir,'backups'),{mode:0o700});
  const recipientKey=join(dir,'recipient.pem'),handoffFile=join(dir,'handoff.json');
  writeFileSync(recipientKey,pair.publicKey.export({type:'spki',format:'pem'}),{mode:0o600});
  const env={BSR_RUN_MODE:'showcase',BSR_CANDIDATE_TRANSPORT:'trusted-local-proxy',HOST:'127.0.0.1',PORT:'4175',
    BSR_PUBLIC_ORIGIN:'https://bsrski.cn',BSR_DB_PATH:join(dir,'data','showcase.sqlite'),
    BSR_BACKUP_DIR:join(dir,'backups'),BSR_PROXY_SECRET:randomBytes(32).toString('hex')};
  try{return fn({dir,recipientKey,handoffFile,env,confirmSynthetic:true});}
  finally{rmSync(dir,{recursive:true,force:true});}
}
function decrypt(envelope){
  const key=privateDecrypt({key:pair.privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},
    Buffer.from(envelope.wrappedKey,'base64'));
  const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(envelope.iv,'base64'));
  decipher.setAAD(Buffer.from(JSON.stringify(envelope.metadata)));
  decipher.setAuthTag(Buffer.from(envelope.tag,'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext,'base64')),decipher.final()]).toString());
}

test('encrypted host initialization hands off six distinct rotated fictional accounts without stdout secrets',()=>fixture(input=>{
  const run=spawnSync(process.execPath,['tools/initialize-aliyun-showcase.mjs','--confirm-synthetic',
    '--recipient-key',input.recipientKey,'--handoff-file',input.handoffFile],{cwd:resolve(import.meta.dirname,'..'),
    env:{...process.env,...input.env},encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  const result=JSON.parse(run.stdout),envelope=JSON.parse(readFileSync(input.handoffFile,'utf8'));
  assert.deepEqual(Object.keys(result).sort(),['accountCount','ok','recipientFingerprint']);
  assert.equal(result.accountCount,6);assert.equal(result.ok,true);
  assert.equal(envelope.metadata.recipientFingerprint,result.recipientFingerprint);
  const payload=decrypt(envelope);
  assert.equal(payload.synthetic,true);assert.equal(payload.accounts.length,6);
  assert.equal(new Set(payload.accounts.flatMap(a=>[a.password,a.initialPassword])).size,12);
  const db=openDb(input.env.BSR_DB_PATH,{runMode:'showcase'});
  try{
    assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n,6);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM units').get().n,48);
    for(const account of payload.accounts){
      const user=db.prepare('SELECT * FROM users WHERE email=?').get(account.email);
      assert.equal(user.role,account.role);assert.equal(user.must_change_password,0);
      assert.match(account.email,/@course\.example\.test$/);
      assert.equal(verifyPassword(account.password,user.password_hash),true);
      assert.equal(verifyPassword(account.initialPassword,user.password_hash),false);
      for(const secret of [account.password,account.initialPassword]){
        assert.ok(!run.stdout.includes(secret)&&!run.stderr.includes(secret));
        assert.ok(!readFileSync(input.handoffFile,'utf8').includes(secret));
      }
    }
  }finally{db.close();}
  if(process.platform!=='win32')assert.equal(lstatSync(input.handoffFile).mode&0o777,0o600);
  const previous=readFileSync(input.env.BSR_DB_PATH),handoff=readFileSync(input.handoffFile);
  assert.throws(()=>initializeAliyunShowcase(input),{code:'COURSE_PATH_ALREADY_EXISTS'});
  assert.deepEqual(readFileSync(input.env.BSR_DB_PATH),previous);
  assert.deepEqual(readFileSync(input.handoffFile),handoff);
}));

test('wrong mode, origin, missing explicit confirmation and weak recipient key create neither database nor handoff',()=>fixture(input=>{
  for(const change of [{confirmSynthetic:false},{env:{...input.env,BSR_RUN_MODE:'candidate'}},
    {env:{...input.env,BSR_PUBLIC_ORIGIN:'https://bsrski.cn.evil.test'}},
    {env:{...input.env,BSR_PUBLIC_ORIGIN:'https://bsrski.cn/'}}]){
    assert.throws(()=>initializeAliyunShowcase({...input,...change}));
    assert.equal(existsSync(input.env.BSR_DB_PATH),false);assert.equal(existsSync(input.handoffFile),false);
  }
  const weak=generateKeyPairSync('rsa',{modulusLength:2048});
  writeFileSync(input.recipientKey,weak.publicKey.export({type:'spki',format:'pem'}));
  assert.throws(()=>initializeAliyunShowcase(input),{code:'COURSE_RSA_3072_REQUIRED'});
  assert.equal(existsSync(input.env.BSR_DB_PATH),false);assert.equal(existsSync(input.handoffFile),false);
  writeFileSync(input.recipientKey,pair.privateKey.export({type:'pkcs8',format:'pem'}));
  assert.throws(()=>initializeAliyunShowcase(input),{code:'COURSE_PUBLIC_KEY_ONLY'});
}));

test('an existing encrypted handoff or init lock refuses any database creation and preserves recovery material',()=>fixture(input=>{
  writeFileSync(input.handoffFile,'existing private handoff',{mode:0o600});
  assert.throws(()=>initializeAliyunShowcase(input),{code:'COURSE_PATH_ALREADY_EXISTS'});
  assert.equal(readFileSync(input.handoffFile,'utf8'),'existing private handoff');
  assert.equal(existsSync(input.env.BSR_DB_PATH),false);
  const second={...input,handoffFile:join(input.dir,'second.json')};
  mkdirSync(input.env.BSR_DB_PATH+'.course-init-lock',{mode:0o700});
  assert.throws(()=>initializeAliyunShowcase(second));
  assert.equal(existsSync(second.handoffFile),false);assert.equal(existsSync(input.env.BSR_DB_PATH),false);
}));

test('handoff authentication rejects modified ciphertext and public metadata',()=>fixture(input=>{
  initializeAliyunShowcase(input);
  const envelope=JSON.parse(readFileSync(input.handoffFile,'utf8'));
  const modified=structuredClone(envelope),bytes=Buffer.from(modified.ciphertext,'base64');
  bytes[0]^=1;modified.ciphertext=bytes.toString('base64');
  assert.throws(()=>decrypt(modified));
  envelope.metadata.origin='https://attacker.example';
  assert.throws(()=>decrypt(envelope));
}));

test('the CLI also initializes through a current-release directory link',()=>fixture(input=>{
  const linked=join(input.dir,'current-release');
  symlinkSync(resolve(import.meta.dirname,'..'),linked,process.platform==='win32'?'junction':'dir');
  const run=spawnSync(process.execPath,[join(linked,'tools','initialize-aliyun-showcase.mjs'),
    '--confirm-synthetic','--recipient-key',input.recipientKey,'--handoff-file',input.handoffFile],
    {env:{...process.env,...input.env},encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).accountCount,6);
  assert.equal(existsSync(input.env.BSR_DB_PATH),true);
  assert.equal(existsSync(input.handoffFile),true);
}));
