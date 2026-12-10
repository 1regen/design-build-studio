import {createHash,timingSafeEqual} from 'node:crypto';
import {firstAdminPage} from './pages.mjs';

export const firstAdminPath='/setup/administrator';
const lifetime=15*60*1000;
const proofPattern=/^[A-Za-z0-9_-]{43}$/;
const emailPattern=/^[^\s@]{1,100}@[^\s@]{1,150}$/;
const message={
  pending:'An earlier invitation is still valid. Ask your Studio operator to help you use it.',
  closed:'First administrator setup is already closed.',
  switch:'This browser is signed in with a different Studio account. Save any work before switching accounts.'
};

export function firstAdminSetup(setting,{accounts,origin,local=false}){
  if(!setting)return null;
  let config;
  try{config=JSON.parse(setting);}catch{return null;}
  if(!emailPattern.test(config?.email||'')||!/^[a-f0-9]{64}$/.test(config?.sha256||'')||
    !Number.isSafeInteger(config?.expires)||config.expires>Date.now()+12*60*60*1000)return null;
  const email=config.email.toLowerCase(),expected=Buffer.from(config.sha256,'hex');
  const cookieName=local?'studio_local-first-admin':'__Host-studio-first-admin';
  const cookie=(proof,age)=>cookieName+'='+proof+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(local?'':'; Secure');
  function valid(proof){
    return Date.now()<config.expires&&proofPattern.test(proof||'')&&
      timingSafeEqual(expected,createHash('sha256').update(proof).digest());
  }
  function matchesEmail(value){return typeof value==='string'&&value.trim().toLowerCase()===email;}
  function browser(authority,readCookie){return authority.origin===origin&&valid(readCookie(cookieName));}
  return {browser,matchesEmail,async handle({req,u,authority,reading,account,readCookie,readBody,form,reply,redirect,hostedPage,actor}){
    if(authority.origin!==origin)return reply(404,'text/plain','Setup is unavailable on this address.');
    if(u.pathname===firstAdminPath+'/proof'&&req.method==='POST'){
      if(req.headers['content-type']!=='text/plain')return reply(415,'text/plain','Open your private setup page.');
      const proof=(await readBody(req,64)).toString('utf8');
      if(!valid(proof))return reply(403,'text/plain','This private setup link is invalid or expired.');
      const age=Math.ceil(Math.min(lifetime,config.expires-Date.now())/1000);
      return reply(204,'text/plain','',{'Set-Cookie':cookie(proof,age)});
    }
    if(u.pathname===firstAdminPath&&reading){
      if(!browser(authority,readCookie))return hostedPage(200,firstAdminPage('link'));
      const status=accounts.operatorFirstAdminStatus(account,email,config.sha256);
      return hostedPage(200,firstAdminPage(status,message[status]));
    }
    if(u.pathname===firstAdminPath+'/activate'&&req.method==='POST'){
      const {confirm}=await form();
      if(!browser(authority,readCookie)||confirm!=='activate')
        return reply(403,'text/plain','Open your private setup page and confirm again.');
      accounts.redeemOperatorFirstAdmin(actor(),email,config.sha256,config.expires);
      return redirect('/admin/accounts',{'Set-Cookie':cookie('',0)});
    }
    return reply(404,'text/plain','Setup page unavailable.');
  }};
}
