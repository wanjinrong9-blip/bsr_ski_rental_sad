// Host-only export of an EXISTING verified synthetic-course backup. No network,
// new backup or plaintext output. The corresponding private key stays off-host.
import {constants,createCipheriv,createHash,createPublicKey,publicEncrypt,randomBytes} from 'node:crypto';
import {closeSync,fchmodSync,fsyncSync,lstatSync,openSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {isInsidePath} from '../src/startup-config.mjs';
import {verifyBackup} from './backup-verify.mjs';

export const backupLimit=32*1024*1024;
export const payloadLimit=Math.ceil(backupLimit*4/3)+65536;
export const envelopeLimit=64*1024*1024;
export const handoffAlgorithm='RSA-OAEP-SHA256+AES-256-GCM';
export const backupPurpose='BSR-ALIYUN-SYNTHETIC-BACKUP';
const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const normalized=path=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path);
export function reject(code){const error=new Error(code);error.code=code;throw error;}
export function sha256(bytes){return createHash('sha256').update(bytes).digest('hex');}
export function absent(path){
  try{lstatSync(path);}catch(error){if(error.code==='ENOENT')return;throw error;}
  reject('HANDOFF_PATH_ALREADY_EXISTS');
}
export function privateDirectory(path){
  const real=realpathSync.native(path),stat=lstatSync(path),preview=join(root,'.preview-private');
  if(!stat.isDirectory()||stat.isSymbolicLink()||normalized(real)!==normalized(path)||
     process.platform!=='win32'&&(stat.mode&0o077)!==0)reject('HANDOFF_PRIVATE_DIRECTORY_REQUIRED');
  if(isInsidePath(root,real)&&(!isInsidePath(preview,real)||
     !readFileSync(join(root,'.gitignore'),'utf8').split(/\r?\n/).includes('/.preview-private/')))
    reject('HANDOFF_REPOSITORY_PATH_FORBIDDEN');
}
export function readPrivate(path,limit){
  if(typeof path!=='string'||!isAbsolute(path))reject('HANDOFF_ABSOLUTE_PATH_REQUIRED');
  privateDirectory(dirname(path));
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size<1||stat.size>limit||
     process.platform!=='win32'&&(stat.mode&0o022)!==0)reject('HANDOFF_FILE_INVALID');
  const bytes=readFileSync(path);
  if(bytes.length!==stat.size||bytes.length>limit)reject('HANDOFF_FILE_CHANGED');
  return bytes;
}
export function persistPrivate(path,bytes){
  const fd=openSync(path,'wx',0o600);
  try{fchmodSync(fd,0o600);writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
  if(process.platform!=='win32'){
    const parent=openSync(dirname(path),'r');
    try{fsyncSync(parent);}finally{closeSync(parent);}
  }
}
function publicRecipient(path){
  const pem=readPrivate(path,16384).toString('utf8');
  if(pem.includes('PRIVATE KEY'))reject('HANDOFF_PUBLIC_KEY_ONLY');
  const key=createPublicKey(pem);
  if(key.asymmetricKeyType!=='rsa'||!Number.isInteger(key.asymmetricKeyDetails?.modulusLength)||
     key.asymmetricKeyDetails.modulusLength<3072)reject('HANDOFF_RSA_3072_REQUIRED');
  return key;
}
export function safeBackupName(name){
  return typeof name==='string'&&/^bsr-[A-Za-z0-9_-]{1,150}\.sqlite$/.test(name)&&basename(name)===name;
}
export function manifestFor(bytes,name){
  const manifest=JSON.parse(bytes.toString('utf8'));
  if(manifest.format!==1||manifest.file!==name||manifest.runMode!=='SHOWCASE'||manifest.synthetic!==true||
     manifest.integrity!=='ok'||manifest.foreignKeyErrors!==0||manifest.restoreDrill!=='PASS'||
     typeof manifest.sha256!=='string'||!/^[a-f0-9]{64}$/.test(manifest.sha256))reject('HANDOFF_MANIFEST_INVALID');
  return manifest;
}
export async function encryptAliyunBackup({backupFile,recipientKey,outputFile}){
  if(typeof outputFile!=='string'||!isAbsolute(outputFile))reject('HANDOFF_ABSOLUTE_PATH_REQUIRED');
  privateDirectory(dirname(outputFile));absent(outputFile);
  if(!safeBackupName(basename(backupFile||'')))reject('HANDOFF_BACKUP_NAME_INVALID');
  const backup=readPrivate(backupFile,backupLimit),manifestBytes=readPrivate(backupFile+'.json',1024*1024);
  if(backup.length+manifestBytes.length>backupLimit)reject('HANDOFF_BACKUP_TOO_LARGE');
  for(const suffix of ['-wal','-shm'])absent(backupFile+suffix);
  const manifest=manifestFor(manifestBytes,basename(backupFile));
  if(sha256(backup)!==manifest.sha256)reject('HANDOFF_BACKUP_HASH_MISMATCH');
  await verifyBackup(backupFile,manifest);
  const key=publicRecipient(recipientKey),recipientFingerprint='sha256:'+sha256(key.export({type:'spki',format:'der'}));
  const metadata={version:1,purpose:backupPurpose,algorithm:handoffAlgorithm,origin:'https://bsrski.cn',
    createdAt:new Date().toISOString(),recipientFingerprint,compression:'gzip'};
  const files=[{name:basename(backupFile),sha256:sha256(backup),data:backup.toString('base64')},
    {name:basename(backupFile)+'.json',sha256:sha256(manifestBytes),data:manifestBytes.toString('base64')}];
  const plain=Buffer.from(JSON.stringify({synthetic:true,files})),compressed=gzipSync(plain,{level:9}),aes=randomBytes(32),iv=randomBytes(12);
  try{
    const cipher=createCipheriv('aes-256-gcm',aes,iv);
    cipher.setAAD(Buffer.from(JSON.stringify(metadata)));
    const ciphertext=Buffer.concat([cipher.update(compressed),cipher.final()]);
    const envelope={metadata,wrappedKey:publicEncrypt({key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},aes).toString('base64'),
      iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
    const encoded=Buffer.from(JSON.stringify(envelope)+'\n');
    if(encoded.length>envelopeLimit)reject('HANDOFF_ENVELOPE_TOO_LARGE');
    persistPrivate(outputFile,encoded);
    return {ok:true,fileCount:2,recipientFingerprint,envelopeSha256:sha256(encoded)};
  }finally{aes.fill(0);plain.fill(0);compressed.fill(0);backup.fill(0);manifestBytes.fill(0);}
}
export function parseOptions(args,mapping){
  const options={};
  for(let i=0;i<args.length;i+=2){
    const key=Object.hasOwn(mapping,args[i])?mapping[args[i]]:null;
    if(!key||options[key]||!args[i+1]||args[i+1].startsWith('--'))reject('HANDOFF_ARGUMENT_INVALID');
    options[key]=args[i+1];
  }
  if(Object.keys(options).length!==Object.keys(mapping).length)reject('HANDOFF_ARGUMENT_INVALID');
  return options;
}
export function cliFailure(error){
  process.stderr.write(JSON.stringify({ok:false,code:/^HANDOFF_[A-Z0-9_]+$/.test(error.code||'')?error.code:'HANDOFF_OPERATION_FAILED'})+'\n');
  process.exitCode=1;
}
export function directCli(url){
  try{return !!process.argv[1]&&normalized(realpathSync.native(process.argv[1]))===normalized(realpathSync.native(fileURLToPath(url)));}
  catch{return false;}
}
if(directCli(import.meta.url)){
  try{process.stdout.write(JSON.stringify(await encryptAliyunBackup(parseOptions(process.argv.slice(2),
    {'--backup-file':'backupFile','--recipient-key':'recipientKey','--output-file':'outputFile'})))+'\n');}
  catch(error){cliFailure(error);}
}
