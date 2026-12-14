import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir,writeFile } from 'node:fs/promises';
import { chromium,expect } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';

// All Auth and Data API requests are intercepted. No accounts or messages created.
const origin=process.argv[2]??'http://127.0.0.1:4173';
assert.match(origin,/^(?:http:\/\/127\.0\.0\.1:4173|https:\/\/sportstageapp(?:--[a-z0-9]+)?\.expo\.app)$/);
const output=`.e2e/login-methods/${new URL(origin).hostname}`;
await mkdir(output,{recursive:true});
const report={checkedAt:new Date().toISOString(),origin,scope:'Browser acceptance with mocked Auth and data; no real calls, emails or accounts.',cases:[],errors:[]};
const browser=await chromium.launch({channel:'chrome'});
let activePage;
try {
  for(const width of [320,390,1280]) {
    for(const phoneFirst of [false,true]) {
      if(origin.startsWith('https:')) await new Promise(resolve=>setTimeout(resolve,10000));
      const id='00000000-0000-4000-8000-000000000001';
      const email='player@example.test',phone='919876543210';
      let completed=phoneFirst;
      let user={id,aud:'authenticated',role:'authenticated',email:phoneFirst?'':email,email_confirmed_at:phoneFirst?undefined:new Date().toISOString(),phone:phoneFirst?phone:'',phone_confirmed_at:phoneFirst?new Date().toISOString():undefined,
        app_metadata:{provider:phoneFirst?'phone':'email',providers:[phoneFirst?'phone':'email']},user_metadata:{display_name:'Test Player',mobile_e164:'+'+phone,sport_codes:['TENNIS'],primary_sport_code:'TENNIS'},created_at:new Date().toISOString()};
      const jwt=(value)=>Buffer.from(JSON.stringify(value)).toString('base64url');
      const now=Math.floor(Date.now()/1000);
      const token=`${jwt({alg:'HS256',typ:'JWT'})}.${jwt({sub:id,aud:'authenticated',role:'authenticated',iat:now,exp:now+3600,iss:'https://lzgnuqwvsioinwwrsdvn.supabase.co/auth/v1'})}.fixture`;
      const session=()=>({access_token:token,refresh_token:'fixture-refresh-token',token_type:'bearer',expires_in:3600,expires_at:now+3600,user});
      const calls={phoneUpdates:0,emailUpdates:0,phoneVerifications:0,profileCompletions:0,unexpected:0};
      const context=await browser.newContext({viewport:{width,height:1000},reducedMotion:'reduce'});
      await context.addInitScript(value=>localStorage.setItem('sb-lzgnuqwvsioinwwrsdvn-auth-token',JSON.stringify(value)),session());
      const page=await context.newPage(); activePage=page;
      page.setDefaultTimeout(30000);
      page.on('pageerror',error=>report.errors.push(error.message));
      const fulfill=(route,data,status=200)=>route.fulfill({status,contentType:'application/json',headers:{'x-supabase-api-version':'2024-01-01','access-control-expose-headers':'x-supabase-api-version'},body:JSON.stringify(data)});
      await page.route('**/auth/v1/**',async route=>{
        const request=route.request(),path=new URL(request.url()).pathname;
        if(path.endsWith('/user')&&request.method()==='GET')return fulfill(route,user);
        if(path.endsWith('/user')&&request.method()==='PUT'){
          const body=request.postDataJSON();
          if(body.phone){assert.equal(body.phone,'+'+phone);calls.phoneUpdates++;}
          else if(body.email){assert.equal(body.email,email);calls.emailUpdates++;}
          else throw Error('Unexpected Auth update');
          return fulfill(route,user);
        }
        if(path.endsWith('/verify')){
          const body=request.postDataJSON();
          assert.equal(body.type,'phone_change');assert.equal(body.phone,'+'+phone);calls.phoneVerifications++;
          if(body.token!=='123456')return fulfill(route,{code:'otp_expired',message:'Invalid OTP'},403);
          user={...user,phone,phone_confirmed_at:new Date().toISOString()};
          return fulfill(route,session());
        }
        calls.unexpected++;
        return fulfill(route,{message:'Unexpected Auth request'},400);
      });
      const sport={id:'00000000-0000-4000-8000-000000000002',code:'TENNIS',name:'Tennis',availability_status:'AVAILABLE',app_route:'/tennis',display_order:1};
      await page.route('**/rest/v1/**',async route=>{
        const path=new URL(route.request().url()).pathname;
        if(path.endsWith('/profiles'))return fulfill(route,[{id,display_name:'Test Player',avatar_url:null,onboarding_status:completed?'COMPLETED':'SPORT_REQUIRED',primary_sport_id:sport.id}]);
        if(path.endsWith('/account_details'))return fulfill(route,[{account_id:id,contact_email:phoneFirst?email:'contact@example.test',contact_phone:phoneFirst?'+919876543211':'+'+phone,age:null,country_code:null,state_name:null,city:null,completed_at:completed?new Date().toISOString():null}]);
        if(path.endsWith('/account_sports'))return fulfill(route,[{sport_id:sport.id,access_status:'ACTIVE',is_primary:true}]);
        if(path.endsWith('/sports'))return fulfill(route,[sport]);
        if(path.endsWith('/rpc/complete_my_account_details')){
          assert.ok(user.email_confirmed_at);
          assert.equal(user.phone_confirmed_at,undefined);
          const body=route.request().postDataJSON();assert.equal(body.p_contact_phone,'+'+phone);assert.equal(body.p_contact_email,email);
          completed=true;calls.profileCompletions++;return fulfill(route,null);
        }
        if(route.request().method()!=='GET'&&!path.includes('/rpc/'))throw Error('Unexpected data write');
        return fulfill(route,[]);
      });
      if(!phoneFirst){
        await page.goto(origin+'/onboarding',{waitUntil:'domcontentloaded'});
        const save=page.getByRole('button',{name:'Save & start playing',exact:true});
        await expect(save).toBeEnabled();
        await save.click();
        await expect(page).toHaveURL(/\/tennis\/?$/);
        assert.equal(calls.profileCompletions,1);assert.equal(calls.phoneUpdates,0);assert.equal(calls.phoneVerifications,0);
        await page.goto(origin+'/login-methods',{waitUntil:'domcontentloaded'});
        await expect(page.getByRole('textbox',{name:'Sign-in phone',exact:true})).toHaveValue('+'+phone);
        await page.getByRole('button',{name:'Verify phone by voice call',exact:true}).click();
        const code=page.getByRole('textbox',{name:'Phone verification code',exact:true});
        await expect(code).toBeVisible();
        await expect(page.getByRole('button',{name:/^Request another call in/})).toBeDisabled();
        await code.fill('111111');
        await page.getByRole('button',{name:'Verify phone for login',exact:true}).click();
        await expect(page.getByText('This verification code or link has expired or was already used. Request a new one.',{exact:true})).toBeVisible();
        await code.fill('123456');
        await page.getByRole('button',{name:'Verify phone for login',exact:true}).click();
        await expect(page.getByText(`Voice-call login verified: +${phone}.`,{exact:true})).toBeVisible();
        assert.equal(user.id,id);assert.equal(calls.phoneUpdates,1);assert.equal(calls.phoneVerifications,2);
      }else{
        await page.goto(origin+'/login-methods',{waitUntil:'domcontentloaded'});
        const field=page.getByRole('textbox',{name:'Sign-in email',exact:true});
        await expect(field).toHaveValue(email);
        await page.getByRole('button',{name:'Send email confirmation',exact:true}).click();
        const check=page.getByRole('button',{name:'Check email verification',exact:true});
        await check.click();
        await expect(page.getByText('Email confirmation is still pending. Open the link in your inbox, then check again.',{exact:true})).toBeVisible();
        user={...user,email,email_confirmed_at:new Date().toISOString()};
        await check.click();
        await expect(page.getByText(`Email login verified: ${email}. You can use an email sign-in link for this account.`,{exact:true})).toBeVisible();
        assert.equal(user.id,id);assert.equal(calls.emailUpdates,1);assert.equal(calls.phoneUpdates,0);
      }
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      const scan=await new AxeBuilder({page}).analyze();
      assert.deepEqual(scan.violations.map(v=>v.id),[]);
      await page.screenshot({path:`${output}/${phoneFirst?'email-link':'phone-link'}-${width}.png`,fullPage:true});
      assert.equal(calls.unexpected,0);
      report.cases.push({width,initialMethod:phoneFirst?'phone':'email',sameAccountId:true,verifiedSecondMethod:true,onboardingWithoutPhoneOtp:!phoneFirst,expiredPhoneCode:!phoneFirst,emailConfirmationPending:phoneFirst,calls,axeViolations:0});
      await context.close();
    }
  }
  const signedOut=await browser.newPage({viewport:{width:390,height:850}});
  activePage=signedOut;
  signedOut.on('pageerror',error=>report.errors.push(error.message));
  let otpRequests=0;
  await signedOut.route('**/auth/v1/otp',route=>{
    const body=route.request().postDataJSON();
    assert.equal(body.create_user,false);
    otpRequests++;
    return route.fulfill({
      status:422,contentType:'application/json',
      headers:{'x-supabase-api-version':'2024-01-01','access-control-expose-headers':'x-supabase-api-version'},
      body:JSON.stringify({code:'otp_disabled',msg:'Signups not allowed for otp'}),
    });
  });
  await signedOut.goto(origin+'/auth',{waitUntil:'domcontentloaded'});
  await signedOut.getByRole('button',{name:'Use voice call OTP',exact:true}).click();
  await signedOut.getByRole('textbox',{name:'Indian mobile number (+91)',exact:true}).fill('9876543210');
  await signedOut.getByRole('button',{name:'Call me with an OTP',exact:true}).click();
  await expect(signedOut.getByText('This mobile number isn’t set up for voice-call sign-in. Please sign in with email, then update and verify your mobile number in Account & privacy → Sign-in methods.',{exact:true})).toBeVisible();
  assert.equal(otpRequests,1);
  await signedOut.getByRole('button',{name:'Use email instead',exact:true}).click();
  await expect(signedOut.getByRole('textbox',{name:'Email address',exact:true})).toBeVisible();
  report.cases.push({unlinkedPhoneEmailFallback:true,otpRequests});
  await signedOut.close();
  assert.deepEqual(report.errors,[]);report.status='PASS';
}catch(error){
  report.status='FAIL';report.failure=error.message;process.exitCode=1;
  if(activePage&&!activePage.isClosed()){report.visibleText=await activePage.locator('body').innerText();await activePage.screenshot({path:`${output}/failure.png`,fullPage:true});}
}finally{await browser.close();await writeFile(`${output}/report.json`,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));}
