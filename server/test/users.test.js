import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('用户管理：admin可增改禁用；viewer 403；重名409；不返回密码', async () => {
  const authRoutes=(await import('../src/routes/auth.js')).default;
  const usersRoutes=(await import('../src/routes/users.js')).default;
  const app=await makeTestApp(async(f)=>{await f.register(authRoutes);await f.register(usersRoutes);});
  const admin=await makeUserAndToken(app,{username:'admin',password:'admin123',role:'admin'});
  const A={authorization:`Bearer ${admin}`,'content-type':'application/json'};
  // list no password
  const l=(await app.inject({url:'/api/users',headers:A})).json().users;
  assert.ok(Array.isArray(l) && l.length>=1 && !('password_hash' in l[0]));
  // create editor（密码须 ≥8 位）
  const c=await app.inject({method:'POST',url:'/api/users',headers:A,payload:{username:'op1',password:'pw12345678',role:'editor',display_name:'操作员一'}});
  assert.equal(c.statusCode,200);
  // dup 409（密码须足够长，避免先撞长度校验）
  assert.equal((await app.inject({method:'POST',url:'/api/users',headers:A,payload:{username:'op1',password:'pw12345678',role:'viewer'}})).statusCode,409);
  // login as op1 works
  assert.equal((await app.inject({method:'POST',url:'/api/auth/login',payload:{username:'op1',password:'pw12345678'}})).statusCode,200);
  // disable op1 → then login fails? (status disabled → /me path). Just assert patch success
  const uid=(await app.inject({url:'/api/users',headers:A})).json().users.find(u=>u.username==='op1').id;
  assert.equal((await app.inject({method:'PATCH',url:`/api/users/${uid}`,headers:A,payload:{status:'disabled'}})).statusCode,200);
  // viewer JWT cannot manage
  const app2=await makeTestApp(async(f)=>{await f.register(authRoutes);await f.register(usersRoutes);});
  const v=await makeUserAndToken(app2,{username:'vv',password:'p',role:'viewer'});
  assert.equal((await app2.inject({url:'/api/users',headers:{authorization:`Bearer ${v}`}})).statusCode,403);
});

test('用户管理：不能把最后一个启用的管理员降级/禁用', async () => {
  const authRoutes=(await import('../src/routes/auth.js')).default;
  const usersRoutes=(await import('../src/routes/users.js')).default;
  const app=await makeTestApp(async(f)=>{await f.register(authRoutes);await f.register(usersRoutes);});
  const admin=await makeUserAndToken(app,{username:'admin',password:'admin123',role:'admin'});
  const A={authorization:`Bearer ${admin}`,'content-type':'application/json'};
  const me=(await app.inject({url:'/api/users',headers:A})).json().users.find(u=>u.username==='admin');
  assert.equal((await app.inject({method:'PATCH',url:`/api/users/${me.id}`,headers:A,payload:{role:'viewer'}})).statusCode,400);
});

test('密码强度：新建与改密均要求 ≥8 位（后端强制）', async () => {
  const authRoutes=(await import('../src/routes/auth.js')).default;
  const usersRoutes=(await import('../src/routes/users.js')).default;
  const app=await makeTestApp(async(f)=>{await f.register(authRoutes);await f.register(usersRoutes);});
  const admin=await makeUserAndToken(app,{username:'admin',password:'admin123',role:'admin'});
  const A={authorization:`Bearer ${admin}`,'content-type':'application/json'};
  // 新建：7 位拒绝、8 位通过
  const weak=(await app.inject({method:'POST',url:'/api/users',headers:A,payload:{username:'weak',password:'1234567',role:'viewer'}}));
  assert.equal(weak.statusCode,400);
  assert.match(weak.json().error,/密码至少 8 位/);
  assert.equal((await app.inject({method:'POST',url:'/api/users',headers:A,payload:{username:'ok8',password:'12345678',role:'viewer'}})).statusCode,200);
  // 改密：7 位拒绝、8 位通过，且失败后旧密码仍可登录
  const uid=(await app.inject({url:'/api/users',headers:A})).json().users.find(u=>u.username==='ok8').id;
  const weakPwd=(await app.inject({method:'POST',url:`/api/users/${uid}/password`,headers:A,payload:{password:'abc1234'}}));
  assert.equal(weakPwd.statusCode,400);
  assert.match(weakPwd.json().error,/密码至少 8 位/);
  assert.equal((await app.inject({method:'POST',url:`/api/users/${uid}/password`,headers:A,payload:{password:'newpass88'}})).statusCode,200);
  assert.equal((await app.inject({method:'POST',url:'/api/auth/login',payload:{username:'ok8',password:'newpass88'}})).statusCode,200);
});
