import test from 'node:test';
import assert from 'node:assert/strict';
import {constants,createCipheriv,createHash,generateKeyPairSync,publicEncrypt,randomBytes} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {initializeAliyunShowcase} from '../tools/initialize-aliyun-showcase.mjs';
import {encryptAliyunBackup,backupPurpose,handoffAlgorithm,sha256} from '../tools/encrypt-aliyun-backup.mjs';
import {decryptAliyunHandoff} from '../tools/decrypt-aliyun-handoff.mjs';
import {createVerifiedBackup,verifyBackup} from '../tools/backup-verify.mjs';

const pair=generateKeyPairSync('rsa',{modulusLength:3072}),root=resolve(import.meta.dirname,'..');
async function fixture(fn){
  const dir=mkdtempSync(join(tmpdir(),'bsr-aliyun-handoff-'));
  mkdirSync(join(dir,'data'),{mode:0o700});mkdirSync(join(dir,'backups'),{mode:0o700});
  const recipientKey=join(dir,'public.pem'),privateKeyFile=join(dir,'private.pem');
  writeFileSync(recipientKey,pair.publicKey.export({type:'spki',format:'pem'}),{mode:0o600});
  writeFileSync(privateKeyFile,pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  const env={BSR_RUN_MODE:'showcase',BSR_CANDIDATE_TRANSPORT:'trusted-local-proxy',HOST:'127.0.0.1',PORT:'4175',
    BSR_PUBLIC_ORIGIN:'https://bsrski.cn',BSR_DB_PATH:join(dir,'data','showcase.sqlite'),
    BSR_BACKUP_DIR:join(dir,'backups'),BSR_PROXY_SECRET:randomBytes(32).toString('hex')};
  try{return await fn({dir,recipientKey,privateKeyFile,env});}finally{rmSync(dir,{recursive:true,force:true});}
}
function sealBackup(payload){
  const recipientFingerprint='sha256:'+createHash('sha256').update(pair.publicKey.export({type:'spki',format:'der'})).digest('hex');
  const metadata={version:1,purpose:backupPurpose,algorithm:handoffAlgorithm,origin:'https://bsrski.cn',
    createdAt:new Date().toISOString(),recipientFingerprint,compression:'gzip'};
  const aes=randomBytes(32),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',aes,iv);
  cipher.setAAD(Buffer.from(JSON.stringify(metadata)));
  const ciphertext=Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify(payload)))),cipher.final()]);
  return {metadata,wrappedKey:publicEncrypt({key:pair.publicKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},aes).toString('base64'),
    iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
}

test('COURSE decrypt keeps only final account secrets; BACKUP round-trip preserves verified bytes and manifest',()=>fixture(async f=>{
  const course=join(f.dir,'course.encrypted.json');
  initializeAliyunShowcase({...f,confirmSynthetic:true,handoffFile:course});
  const accountOutput=join(f.dir,'accounts');
  await decryptAliyunHandoff({envelopeFile:course,privateKeyFile:f.privateKeyFile,outputDir:accountOutput});
  const accountText=readFileSync(join(accountOutput,'accounts.txt'),'utf8');
  const accounts=JSON.parse(readFileSync(join(accountOutput,'accounts.json'),'utf8')).accounts;
  assert.equal(accounts.length,6);
  for(const account of accounts){
    assert.deepEqual(Object.keys(account).sort(),['email','name','password','role']);
    assert.ok(accountText.includes(account.password));
  }
  assert.ok(!accountText.includes('initialPassword'));
  const made=await createVerifiedBackup({sourcePath:f.env.BSR_DB_PATH,outputDir:f.env.BSR_BACKUP_DIR});
  const before=readFileSync(made.backupPath),manifestBefore=readFileSync(made.manifestPath);
  const encrypted=join(f.dir,'backup.encrypted.json');
  const info=await encryptAliyunBackup({backupFile:made.backupPath,recipientKey:f.recipientKey,outputFile:encrypted});
  assert.equal(info.envelopeSha256,sha256(readFileSync(encrypted)));
  const output=join(f.dir,'restored-files');
  await decryptAliyunHandoff({envelopeFile:encrypted,privateKeyFile:f.privateKeyFile,outputDir:output});
  assert.deepEqual(readFileSync(join(output,basename(made.backupPath))),before);
  assert.deepEqual(readFileSync(join(output,basename(made.manifestPath))),manifestBefore);
  assert.deepEqual(readFileSync(made.backupPath),before);
  assert.deepEqual(readFileSync(made.manifestPath),manifestBefore);
  await verifyBackup(join(output,basename(made.backupPath)),JSON.parse(manifestBefore));
  await assert.rejects(decryptAliyunHandoff({envelopeFile:encrypted,privateKeyFile:f.privateKeyFile,outputDir:output}),{code:'HANDOFF_PATH_ALREADY_EXISTS'});
  const bad=JSON.parse(readFileSync(encrypted,'utf8'));bad.metadata.origin='https://evil.example';
  const altered=join(f.dir,'altered.json');writeFileSync(altered,JSON.stringify(bad),{mode:0o600});
  const absentOutput=join(f.dir,'must-not-exist');
  await assert.rejects(decryptAliyunHandoff({envelopeFile:altered,privateKeyFile:f.privateKeyFile,outputDir:absentOutput}));
  assert.equal(existsSync(absentOutput),false);
}));

test('authenticated payloads still reject unsafe backup basenames and incorrect hashes before creating output',()=>fixture(async f=>{
  for(const files of [
    [{name:'../../escape.sqlite',sha256:'0'.repeat(64),data:'AA=='},{name:'../../escape.sqlite.json',sha256:'0'.repeat(64),data:'AA=='}],
    [{name:'bsr-test.sqlite',sha256:'0'.repeat(64),data:'AA=='},{name:'bsr-test.sqlite.json',sha256:'0'.repeat(64),data:'AA=='}]
  ]){
    const envelope=join(f.dir,'bad-'+randomBytes(4).toString('hex')+'.json'),output=join(f.dir,'out-'+randomBytes(4).toString('hex'));
    writeFileSync(envelope,JSON.stringify(sealBackup({synthetic:true,files})),{mode:0o600});
    await assert.rejects(decryptAliyunHandoff({envelopeFile:envelope,privateKeyFile:f.privateKeyFile,outputDir:output}));
    assert.equal(existsSync(output),false);
  }
}));

test('both CLIs execute through a release-directory symlink instead of silently exiting',()=>fixture(async f=>{
  const alias=join(f.dir,'app');symlinkSync(root,alias,'junction');
  for(const name of ['encrypt-aliyun-backup.mjs','decrypt-aliyun-handoff.mjs']){
    const result=spawnSync(process.execPath,[join(alias,'tools',name)],{encoding:'utf8'});
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/HANDOFF_ARGUMENT_INVALID/);
    assert.equal(result.stdout,'');
  }
}));
