// Local-only recovery. Private keys never leave this machine. Newly created
// 0700 output directories receive only 0600 files; Windows ACLs remain an
// operator responsibility. COURSE output deliberately excludes initial secrets.
import {constants,createDecipheriv,createPrivateKey,createPublicKey,privateDecrypt} from 'node:crypto';
import {lstatSync,mkdirSync} from 'node:fs';
import {dirname,isAbsolute,join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {verifyBackup} from './backup-verify.mjs';
import {absent,backupLimit,backupPurpose,cliFailure,directCli,envelopeLimit,handoffAlgorithm,manifestFor,parseOptions,
  payloadLimit,persistPrivate,privateDirectory,readPrivate,reject,safeBackupName,sha256} from './encrypt-aliyun-backup.mjs';

const coursePurpose='BSR-ALIYUN-SYNTHETIC-COURSE';
function base64(value,limit){
  if(typeof value!=='string'||value.length>Math.ceil(limit/3)*4||!value||value.length%4!==0||
     /[^A-Za-z0-9+/=]/.test(value))reject('HANDOFF_BASE64_INVALID');
  const bytes=Buffer.from(value,'base64');
  if(bytes.length>limit||bytes.toString('base64')!==value)reject('HANDOFF_BASE64_INVALID');
  return bytes;
}
function courseFiles(payload,metadata){
  const roles=['admin','customer','staff','manager','contractor','owner'];
  if(payload?.synthetic!==true||!Array.isArray(payload.accounts)||payload.accounts.length!==6||
     new Set(payload.accounts.map(a=>a.role)).size!==6)reject('HANDOFF_COURSE_PAYLOAD_INVALID');
  const accounts=payload.accounts.map(account=>{
    if(!roles.includes(account.role)||account.email!==`${account.role}@course.example.test`||
       typeof account.name!=='string'||!account.name.startsWith('虚构')||account.name.length>120||
       /[\x00-\x1f\x7f]/.test(account.name)||typeof account.password!=='string'||account.password.length<12||
       account.password.length>256||/[\x00-\x1f\x7f]/.test(account.password))reject('HANDOFF_COURSE_PAYLOAD_INVALID');
    return {role:account.role,name:account.name,email:account.email,password:account.password};
  });
  const json=JSON.stringify({synthetic:true,origin:metadata.origin,accounts},null,2)+'\n';
  const text='BSR 自有合成课程账号（模拟交易）\n'+accounts.map(a=>`${a.name} (${a.role})\n账号：${a.email}\n密码：${a.password}`).join('\n\n')+'\n';
  return [{name:'accounts.json',bytes:Buffer.from(json)},{name:'accounts.txt',bytes:Buffer.from(text)}];
}
function backupFiles(payload){
  if(payload?.synthetic!==true||!Array.isArray(payload.files)||payload.files.length!==2)reject('HANDOFF_BACKUP_PAYLOAD_INVALID');
  const sqlite=payload.files.find(file=>safeBackupName(file.name));
  const manifest=payload.files.find(file=>file.name===sqlite?.name+'.json');
  if(!sqlite||!manifest||sqlite===manifest)reject('HANDOFF_BACKUP_NAME_INVALID');
  const files=[sqlite,manifest].map(file=>{
    if(typeof file.sha256!=='string'||!/^[a-f0-9]{64}$/.test(file.sha256))reject('HANDOFF_BACKUP_HASH_MISMATCH');
    const bytes=base64(file.data,file===manifest?1024*1024:backupLimit);
    if(sha256(bytes)!==file.sha256)reject('HANDOFF_BACKUP_HASH_MISMATCH');
    return {name:file.name,bytes};
  });
  if(files.reduce((n,file)=>n+file.bytes.length,0)>backupLimit)reject('HANDOFF_BACKUP_TOO_LARGE');
  const meta=manifestFor(files[1].bytes,files[0].name);
  if(sha256(files[0].bytes)!==meta.sha256)reject('HANDOFF_BACKUP_HASH_MISMATCH');
  return {files,manifest:meta};
}
export async function decryptAliyunHandoff({envelopeFile,privateKeyFile,outputDir}){
  if(typeof outputDir!=='string'||!isAbsolute(outputDir))reject('HANDOFF_ABSOLUTE_PATH_REQUIRED');
  privateDirectory(dirname(outputDir));absent(outputDir);
  const keyBytes=readPrivate(privateKeyFile,65536);
  if(process.platform!=='win32'&&(lstatSync(privateKeyFile).mode&0o077)!==0)reject('HANDOFF_PRIVATE_KEY_PERMISSIONS');
  let key;
  try{key=createPrivateKey(keyBytes);}finally{keyBytes.fill(0);}
  if(key.asymmetricKeyType!=='rsa'||!Number.isInteger(key.asymmetricKeyDetails?.modulusLength)||
     key.asymmetricKeyDetails.modulusLength<3072)reject('HANDOFF_RSA_3072_REQUIRED');
  const recipientFingerprint='sha256:'+sha256(createPublicKey(key).export({type:'spki',format:'der'}));
  const envelope=JSON.parse(readPrivate(envelopeFile,envelopeLimit).toString('utf8')),metadata=envelope.metadata;
  if(metadata?.version!==1||metadata.algorithm!==handoffAlgorithm||metadata.origin!=='https://bsrski.cn'||
     metadata.recipientFingerprint!==recipientFingerprint||![coursePurpose,backupPurpose].includes(metadata.purpose)||
     typeof metadata.createdAt!=='string'||!Number.isFinite(Date.parse(metadata.createdAt))||
     (metadata.purpose===backupPurpose?metadata.compression!=='gzip':metadata.compression!==undefined))reject('HANDOFF_METADATA_INVALID');
  const iv=base64(envelope.iv,12),tag=base64(envelope.tag,16);
  if(iv.length!==12||tag.length!==16)reject('HANDOFF_CRYPTO_PARAMETERS_INVALID');
  const wrapped=base64(envelope.wrappedKey,key.asymmetricKeyDetails.modulusLength/8);
  if(wrapped.length!==key.asymmetricKeyDetails.modulusLength/8)reject('HANDOFF_CRYPTO_PARAMETERS_INVALID');
  const ciphertext=base64(envelope.ciphertext,metadata.purpose===coursePurpose?65536:payloadLimit);
  const aes=privateDecrypt({key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},wrapped);
  let decrypted,plain;
  try{
    if(aes.length!==32)reject('HANDOFF_CRYPTO_PARAMETERS_INVALID');
    const decipher=createDecipheriv('aes-256-gcm',aes,iv);
    decipher.setAAD(Buffer.from(JSON.stringify(metadata)));decipher.setAuthTag(tag);
    decrypted=Buffer.concat([decipher.update(ciphertext),decipher.final()]);
    plain=metadata.purpose===backupPurpose?gunzipSync(decrypted,{maxOutputLength:payloadLimit}):decrypted;
    const payload=JSON.parse(plain.toString('utf8'));
    let files,manifest;
    if(metadata.purpose===coursePurpose)files=courseFiles(payload,metadata);
    else ({files,manifest}=backupFiles(payload));
    mkdirSync(outputDir,{mode:0o700});
    for(const file of files)persistPrivate(join(outputDir,file.name),file.bytes);
    if(manifest)await verifyBackup(join(outputDir,files[0].name),manifest);
    return {ok:true,purpose:metadata.purpose,fileCount:files.length};
  }finally{aes.fill(0);decrypted?.fill(0);if(plain!==decrypted)plain?.fill(0);}
}
if(directCli(import.meta.url)){
  try{process.stdout.write(JSON.stringify(await decryptAliyunHandoff(parseOptions(process.argv.slice(2),
    {'--envelope-file':'envelopeFile','--private-key':'privateKeyFile','--output-dir':'outputDir'})))+'\n');}
  catch(error){cliFailure(error);}
}
