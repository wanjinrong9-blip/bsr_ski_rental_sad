// Host-only setup for owner-authorized fictional course identities, never real
// CANDIDATE accounts. Run as the private data-directory owner with the managed
// environment loaded privately. No credentials belong in command arguments.
// Handoff is persisted BEFORE SQLite initialization; keep it even after errors.
// Decrypt: RSA-OAEP/SHA-256 unwraps wrappedKey; AES-256-GCM uses iv, tag and
// Buffer.from(JSON.stringify(envelope.metadata)) as AAD. All blobs are base64.
import {constants as cryptoConstants,createCipheriv,createHash,createPublicKey,publicEncrypt,randomBytes} from 'node:crypto';
import {closeSync,fchmodSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,rmdirSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validateRuntimeConfig} from '../src/runtime-config.mjs';
import {initializeShowcase,preflightRuntime} from '../src/runtime-provenance.mjs';
import {openDb,verifyPassword} from '../src/db.mjs';
import {candidateChangePassword,candidateProvisionAccount} from '../src/identity.mjs';
import {isInsidePath} from '../src/startup-config.mjs';

const projectRoot=resolve(fileURLToPath(new URL('..',import.meta.url)));
const names={admin:'虚构课程权限管理员',customer:'虚构课程体验顾客',staff:'虚构课程租赁专员',
  manager:'虚构课程门店经理',contractor:'虚构课程维修技师',owner:'虚构课程经营负责人'};
function reject(code){const error=new Error(code);error.code=code;throw error;}
function absent(path){
  try{lstatSync(path);}catch(error){if(error.code==='ENOENT')return;throw error;}
  reject('COURSE_PATH_ALREADY_EXISTS');
}
const normalized=path=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path);
function privateDirectory(path,root){
  const real=realpathSync.native(path),stat=lstatSync(path);
  if(!stat.isDirectory()||stat.isSymbolicLink()||normalized(real)!==normalized(path)||
     isInsidePath(root,real)||process.platform!=='win32'&&(stat.mode&0o077)!==0)
    reject('COURSE_PRIVATE_DIRECTORY_REQUIRED');
  return real;
}
function recipient(path){
  if(typeof path!=='string'||!isAbsolute(path))reject('COURSE_PUBLIC_KEY_INVALID');
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16384||stat.size<100||
     process.platform!=='win32'&&(stat.mode&0o022)!==0)reject('COURSE_PUBLIC_KEY_INVALID');
  const pem=readFileSync(path,'utf8');
  if(pem.includes('PRIVATE KEY'))reject('COURSE_PUBLIC_KEY_ONLY');
  const key=createPublicKey(pem);
  if(key.asymmetricKeyType!=='rsa'||key.asymmetricKeyDetails?.modulusLength<3072)
    reject('COURSE_RSA_3072_REQUIRED');
  const fingerprint='sha256:'+createHash('sha256').update(key.export({format:'der',type:'spki'})).digest('hex');
  return {key,fingerprint};
}
function encryptedHandoff(payload,key,metadata){
  const aes=randomBytes(32),iv=randomBytes(12),plain=Buffer.from(JSON.stringify(payload));
  try{
    const cipher=createCipheriv('aes-256-gcm',aes,iv);
    cipher.setAAD(Buffer.from(JSON.stringify(metadata)));
    const ciphertext=Buffer.concat([cipher.update(plain),cipher.final()]);
    return {metadata,wrappedKey:publicEncrypt({key,padding:cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash:'sha256'},aes).toString('base64'),iv:iv.toString('base64'),
      tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
  }finally{aes.fill(0);plain.fill(0);}
}
function persistHandoff(path,envelope){
  const fd=openSync(path,'wx',0o600);
  try{
    fchmodSync(fd,0o600);
    writeFileSync(fd,JSON.stringify(envelope)+'\n','utf8');
    fsyncSync(fd);
  }finally{closeSync(fd);}
  if(process.platform!=='win32'){
    const directory=openSync(dirname(path),'r');
    try{fsyncSync(directory);}finally{closeSync(directory);}
  }
}

export function initializeAliyunShowcase({env=process.env,confirmSynthetic=false,recipientKey,handoffFile},
  {root=projectRoot}={}){
  let stage='validation',lock,locked=false;
  const oldMask=process.umask(0o077);
  try{
    if(confirmSynthetic!==true||env.BSR_RUN_MODE!=='showcase'||
       env.BSR_CANDIDATE_TRANSPORT!=='trusted-local-proxy'||env.BSR_PUBLIC_ORIGIN!=='https://bsrski.cn')
      reject('COURSE_SYNTHETIC_CONFIRMATION_REQUIRED');
    if(typeof env.BSR_DB_PATH!=='string'||!isAbsolute(env.BSR_DB_PATH)||
       typeof handoffFile!=='string'||!isAbsolute(handoffFile))reject('COURSE_ABSOLUTE_PATH_REQUIRED');
    root=realpathSync.native(root);
    const config=validateRuntimeConfig(env,{root,publicDir:join(root,'public')});
    if(config.host!=='127.0.0.1'||config.port!==4175)reject('COURSE_LOOPBACK_4175_REQUIRED');
    privateDirectory(dirname(config.dbPath),root);
    privateDirectory(config.backupDir,root);
    privateDirectory(dirname(handoffFile),root);
    handoffFile=resolve(handoffFile);
    if([config.dbPath,...['-wal','-shm','.init-lock','.course-init-lock'].map(s=>config.dbPath+s),resolve(recipientKey||'')]
      .some(path=>normalized(path)===normalized(handoffFile)))reject('COURSE_HANDOFF_PATH_CONFLICT');
    for(const suffix of ['','-wal','-shm','.init-lock'])absent(config.dbPath+suffix);
    absent(handoffFile);
    if(preflightRuntime(config).status!=='needs_init')reject('COURSE_DATABASE_ALREADY_EXISTS');
    const {key,fingerprint}=recipient(recipientKey);
    lock=config.dbPath+'.course-init-lock';
    mkdirSync(lock,{mode:0o700});locked=true;
    for(const suffix of ['','-wal','-shm','.init-lock'])absent(config.dbPath+suffix);
    absent(handoffFile);
    const secret=()=>randomBytes(24).toString('base64url')+'!Aa9';
    const accounts=Object.entries(names).map(([role,name])=>({role,name,email:`${role}@course.example.test`,
      initialPassword:secret(),password:secret()}));
    const metadata={version:1,purpose:'BSR-ALIYUN-SYNTHETIC-COURSE',algorithm:'RSA-OAEP-SHA256+AES-256-GCM',
      origin:config.publicOrigin,createdAt:new Date().toISOString(),recipientFingerprint:fingerprint};
    stage='handoff';
    persistHandoff(handoffFile,encryptedHandoff({synthetic:true,dbPath:config.dbPath,accounts},key,metadata));
    stage='database';
    const admin=accounts[0];
    const initialized=initializeShowcase(config,{operator:'aliyun-owned-synthetic-course-setup',
      ...admin,password:admin.initialPassword});
    const db=openDb(config.dbPath,{runMode:'showcase'});
    try{
      stage='provisioning';
      let actor=db.prepare('SELECT * FROM users WHERE id=?').get(initialized.id);
      candidateChangePassword(db,actor,{currentPassword:admin.initialPassword,newPassword:admin.password},{runMode:'showcase'});
      actor=db.prepare('SELECT * FROM users WHERE id=?').get(initialized.id);
      const storeId=db.prepare('SELECT id FROM stores ORDER BY id LIMIT 1').get().id;
      for(const account of accounts.slice(1)){
        const created=candidateProvisionAccount(db,actor,{...account,storeId,temporaryPassword:account.initialPassword,
          verificationRef:'FICTIONAL-ALIYUN-COURSE-OWNED-IDENTITIES'},{runMode:'showcase'});
        const user=db.prepare('SELECT * FROM users WHERE id=?').get(created.id);
        candidateChangePassword(db,user,{currentPassword:account.initialPassword,newPassword:account.password},{runMode:'showcase'});
      }
      stage='verification';
      for(const account of accounts){
        const user=db.prepare('SELECT * FROM users WHERE email=?').get(account.email);
        if(user?.role!==account.role||user.must_change_password!==0||
           !verifyPassword(account.password,user.password_hash)||verifyPassword(account.initialPassword,user.password_hash))
          reject('COURSE_ACCOUNT_VERIFICATION_FAILED');
      }
      if(db.prepare('SELECT COUNT(*) n FROM users').get().n!==6)reject('COURSE_ACCOUNT_COUNT_INVALID');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }finally{db.close();}
    if(preflightRuntime(config,{requireReady:true}).status!=='ready')reject('COURSE_NOT_READY');
    return {ok:true,accountCount:6,recipientFingerprint:fingerprint};
  }catch(error){
    error.stage=stage;
    throw error;
  }finally{
    try{if(locked)rmdirSync(lock);}finally{process.umask(oldMask);}
  }
}

function options(args){
  const result={confirmSynthetic:false};
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(arg==='--confirm-synthetic'&&!result.confirmSynthetic){result.confirmSynthetic=true;continue;}
    const key={'--recipient-key':'recipientKey','--handoff-file':'handoffFile'}[arg];
    if(!key||result[key]||!args[i+1]||args[i+1].startsWith('--'))reject('COURSE_ARGUMENT_INVALID');
    result[key]=args[++i];
  }
  if(!result.recipientKey||!result.handoffFile)reject('COURSE_ARGUMENT_INVALID');
  return result;
}
if(process.argv[1]&&realpathSync.native(resolve(process.argv[1]))===realpathSync.native(fileURLToPath(import.meta.url))){
  try{process.stdout.write(JSON.stringify(initializeAliyunShowcase(options(process.argv.slice(2))))+'\n');}
  catch(error){
    // Never echo raw crypto/SQLite errors, arguments, environment or credential data.
    process.stderr.write(JSON.stringify({ok:false,code:/^COURSE_[A-Z0-9_]+$/.test(error.code||'')?
      error.code:'COURSE_INITIALIZATION_FAILED',stage:error.stage||'arguments'})+'\n');
    process.exitCode=1;
  }
}
