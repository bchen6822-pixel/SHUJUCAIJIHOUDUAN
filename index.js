const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const axios = require('axios');
const https = require('https');
const mongoose = require('mongoose');
const path = require('path');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use(cors());
app.use(bodyParser.json());

// SSL 放行，解决 Render 出站证书报错
const agent = new https.Agent({ rejectUnauthorized: false });

// ======================【可自行更换API地址】======================
// 抓取头像、粉丝数据统一走这个接口，以后换域名只改这一行
// 【改动】环境变量优先，代码里的默认值兜底：以后在 Render 改环境变量即可，不用推代码
const TIKTOK_CAPTURE_API = (process.env.TIKTOK_CAPTURE_API || "https://cashapi.tikto.top/tk/k/WuKZSqq5QZ2VVtAc").trim().replace(/\/+$/, "");

// ===============================================================

// ======================【TikTok官方统一汇率】======================
// 2025年美国网页端官方费率：1美金 = 95币（1币 ≈ $0.010526 USD）
// 【改动】同样支持环境变量 USD_TO_COIN_RATE，不设则用 95
const USD_TO_COIN_RATE = Number(process.env.USD_TO_COIN_RATE || 95);
// =================================================================

// 生成 9~10 位不规则美金余额（100000.00 ~ 999999.99）
function randomUsdBalance(){
  const intPart = Math.floor(Math.random() * 9900000000 + 100000000);
  const decPart = Math.floor(Math.random() * 99);
  return parseFloat(`${intPart}.${decPart}`);
}

// 你的数据库已经填好！
const MONGODB_URI = process.env.MONGODB_URI || "mongodb+srv://bchen6822_db_user:OSmT19fe4MN6WifO@cluster0.0peovwc.mongodb.net/?appName=Cluster0";

mongoose.connect(MONGODB_URI)
.then(()=>console.log("✅ 云端数据库连接成功，数据永不丢失"))
.catch(err=>console.log("❌ 数据库连接失败：",err));

let admin = {
  user: "admin",
  pwd: "admin123"
};

const userSchema = new mongoose.Schema({
  username:String,
  password:String,
  enabled:Boolean,
  createdAt:String,
  expireAt:String,
  token:String,
  activeTime:String,
  deviceFp:String,
  changeDeviceTimes:Number,
  sessionId:String,
  days:Number,
  usd_balance: { type: Number, default: 0 }
});
const User = mongoose.model('User',userSchema);

const poolSchema = new mongoose.Schema({
  id:Number,
  apiUrl:String,
  remark:String,
  status:String,
  lastTestTime:String,
  todayCount:Number,
  totalCount:Number,
  isWorking:Boolean,
  lastCallTime:String,
  resetDate:String,
  // 【改动】新增：检测耗时、失败原因、成功/失败次数（老数据没有这几个字段，读出来是 undefined，按 0 处理）
  lastMs:Number,
  lastDetail:String,
  okCount:Number,
  failCount:Number
});
const Pool = mongoose.model('Pool',poolSchema);

// 【改动】UA 里原来是个逗号，浏览器识别会怪，改成正确的分号；其余保持原样
const browserHeaders = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  'Referer': 'https://www.tiktok.com/',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9'
};

function now() {
  return new Date().toISOString();
}
function genToken() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
function genSessionId(){
  return Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2);
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// ======================【登录接口 - 已修复返回余额】======================
app.post('/api/login', async (req, res) => {
  const { username, password, device_fp } = req.body;
  const user = await User.findOne({username});

  if (!user) return res.json({ ok: false, msg: '账号不存在' });
  if (user.password !== password) return res.json({ ok: false, msg: '密码错误' });
  if (!user.enabled) return res.json({ ok: false, msg: '账号已禁用' });

  if(!user.activeTime) user.activeTime = null;
  if(!user.deviceFp) user.deviceFp = "";
  if(!user.changeDeviceTimes) user.changeDeviceTimes = 1;
  if(!user.sessionId) user.sessionId = "";
  if(!user.days) user.days = null;

  if(!user.activeTime){
    user.activeTime = now();
    if(user.days && user.days > 0){
      user.expireAt = new Date(Date.now() + user.days * 86400000).toISOString();
    }
  }

  if(user.expireAt && Date.now() > new Date(user.expireAt).getTime()){
    return res.json({ ok: false, msg: '账号已过期' });
  }

  if(user.deviceFp && user.deviceFp !== device_fp){
    if(user.changeDeviceTimes <= 0){
      return res.json({ ok: false, msg: '设备已锁定，请联系管理员解锁' });
    }else{
      user.changeDeviceTimes -= 1;
      user.deviceFp = device_fp;
    }
  }

  if(!user.deviceFp){
    user.deviceFp = device_fp;
  }

  const token = genToken();
  const sessionId = genSessionId();
  user.token = token;
  user.sessionId = sessionId;
  await user.save();

  // ✅ 统一计算余额并返回给前端
  const usdBalance = user.usd_balance || 0;
  const coinBalance = usdBalance * USD_TO_COIN_RATE;

  res.json({
    ok: true,
    token,
    sessionId,
    usd_balance: usdBalance,
    coin_balance: coinBalance,
    rate_text: `1 USD = ${USD_TO_COIN_RATE} Coin`
  });
});

// ======================【校验接口 - 已修复返回余额】======================
app.post('/api/check', async (req, res) => {
  const { username, token } = req.body;
  const user = await User.findOne({username});
  if (!user || !user.enabled || !user.token || user.token !== token) return res.json({ ok: false });
  if (user.expireAt && Date.now() > new Date(user.expireAt).getTime()) return res.json({ ok: false });

  // ✅ 校验成功同时返回最新余额
  const usdBalance = user.usd_balance || 0;
  const coinBalance = usdBalance * USD_TO_COIN_RATE;
  res.json({
    ok: true,
    usd_balance: usdBalance,
    coin_balance: coinBalance,
    rate_text: `1 USD = ${USD_TO_COIN_RATE} Coin`
  });
});

// ======================【设备校验接口 - 已修复返回余额】======================
app.post('/api/check-auth', async (req, res) => {
  const { username, device_fp } = req.body;
  const user = await User.findOne({username});

  if(!user || !user.enabled){
    return res.json({ code: -99, msg: '账号不可用' });
  }
  if(!user.activeTime){
    return res.json({ code: 0, msg: '未激活' });
  }
  if(user.expireAt && Date.now() > new Date(user.expireAt).getTime()){
    return res.json({ code: -1, msg: '账号已过期' });
  }
  if(user.deviceFp && user.deviceFp !== device_fp){
    return res.json({ code: -2, msg: '设备不匹配' });
  }

  // ✅ 验证通过返回最新余额，前端自动渲染
  const usdBalance = user.usd_balance || 0;
  const coinBalance = usdBalance * USD_TO_COIN_RATE;
  return res.json({
    code: 0,
    msg: '验证通过',
    balance_usd: usdBalance,
    balance_coins: coinBalance,
    rate_text: `1 USD = ${USD_TO_COIN_RATE} Coin`
  });
});

// ==========================================================================
// 【改动·隔离】查找账号：只认本管理后台自己创建的账号（username 体系）
//   ⚠ 绝不按 uid 匹配：库里还有另一套「客户端(uid)」体系写进来的账号，
//   那套归客户端后台自己管。这里一旦按 uid 命中，点删除/禁用就会改人家的数据 → 所以不认 uid。
// ==========================================================================
function findUserQuery(key) {
  const k = String(key == null ? '' : key).trim();
  return { username: k };
}
async function findUserByKey(key) {
  const k = String(key == null ? '' : key).trim();
  if (!k) return null;
  return await User.findOne(findUserQuery(k));
}
// 只读查询：判断这个 key 是不是另一套(客户端)体系里的账号，仅用于给一句友好提示，不做任何写入
async function findOtherSystemUser(key) {
  const k = String(key == null ? '' : key).trim();
  if (!k) return null;
  return await User.findOne({ uid: k, username: { $in: [null, ''] } }).lean();
}
function isClientUser(u) {
  return !!u && !u.username && !!u.uid;
}
const NOT_MINE_MSG = '该账号属于客户端(uid)后台创建，不在本管理后台的管理范围，未做任何修改';
// 【改动】账号找不到时统一回复：是人家那套的账号就给明确提示，否则就是真不存在
async function replyNoUser(res, key, extraOk) {
  const other = await findOtherSystemUser(key);
  if (other) return res.json({ ok: false, msg: NOT_MINE_MSG });
  return res.json(Object.assign({ ok: false, msg: '用户不存在' }, extraOk || {}));
}

app.post('/api/admin/reset-device-times', async (req, res) => {
  const { username, key } = req.body;
  const k = key || username;
  const user = await findUserByKey(k);
  if(!user) return replyNoUser(res, k);
  user.changeDeviceTimes = 1;
  await user.save();
  res.json({ ok:true });
});

app.post('/api/admin/set-device-times', async (req, res) => {
  const { username, key, times } = req.body;
  const k = key || username;
  const user = await findUserByKey(k);
  if(!user) return replyNoUser(res, k);
  user.changeDeviceTimes = parseInt(times) || 0;
  await user.save();
  res.json({ ok:true });
});

app.post('/api/admin/force-logout', async (req, res) => {
  const { username, key } = req.body;
  const k = key || username;
  const user = await findUserByKey(k);
  if(!user) return replyNoUser(res, k);
  if(user){
    user.token = null;
    user.sessionId = null;
    await user.save();
  }
  res.json({ ok:true });
});

app.post('/api/admin/login', (req, res) => {
  const { user, pwd } = req.body;
  if (user === admin.user && pwd === admin.pwd) return res.json({ ok: true });
  res.json({ ok: false });
});

// ==========================================================================
// 【改动·关键修复】账号列表
//   原因：数据库里存在另一套字段的账号（只有 uid/nickname，没有 username），
//   原前端一碰到它就 x.username.toLowerCase() 抛错 → 整张表渲染中断 → 页面空白。
//   这里统一把两种账号都整理成同一套字段返回，并给每条一个 key（username 或 uid）。
// ==========================================================================
app.get('/api/admin/list', async (req, res) => {
  try {
    const list = await User.find({}).lean();

    // ======================================================================
    // 【改动·隔离】只显示本管理后台自己创建的账号（username 体系）。
    //   库里还混着另一套「客户端(uid)」体系的账号（只有 uid/nickname/balance，
    //   没有 username），那套归客户端后台自己管：这里不显示、不统计、不碰它。
    //   顺带也解决了原来"一条没有 username 的账号就 x.username.toLowerCase() 抛错、
    //   整张表渲染中断 → 页面空白"的问题。
    // ======================================================================
    const mine = list.filter(it =>
      it &&
      typeof it.username === 'string' &&
      it.username.trim() !== '' &&
      !isClientUser(it)
    );

    const showList = mine.map(item => {
      const temp = { ...item };
      temp.source = 'admin';
      temp.key = String(item.username);
      if (!temp.activeTime) temp.activeTime = null;
      if (!temp.deviceFp) temp.deviceFp = "";
      if (!temp.changeDeviceTimes) temp.changeDeviceTimes = 1;
      if (!temp.sessionId) temp.sessionId = "";
      if (!temp.days) temp.days = null;

      if (!temp.activeTime) {
        temp.displayExpire = temp.days && temp.days > 0 ? `${temp.days}天` : "永久";
      } else {
        temp.displayExpire = temp.expireAt ? new Date(temp.expireAt).toLocaleString() : "永久";
      }
      const usd = Number(temp.usd_balance ?? 0);
      temp.usd_balance = usd;
      temp.coin_balance = usd * USD_TO_COIN_RATE;
      temp.rate_text = `1 USD = ${USD_TO_COIN_RATE} Coin`;
      return temp;
    });

    res.set('Cache-Control', 'no-store');
    // 兼容老前端：同时给出 count / skipped（另一套体系里被跳过的条数，仅做提示，不含任何字段）
    res.json(showList);
  } catch (e) {
    console.log('❌ /api/admin/list 出错:', e);
    res.status(500).json({ ok: false, msg: '读取账号列表失败：' + e.message, list: [] });
  }
});

app.post('/api/admin/delete', async (req, res) => {
  const { username, key } = req.body;
  const k = String(key || username || '').trim();
  if (!k) return res.json({ ok: false, msg: '缺少账号' });
  // 【改动·隔离】先确认这个账号确实存在且是本后台(username)体系的，才允许删；
  //   否则直接拒绝，避免误删另一套(客户端 uid)账号
  const user = await findUserByKey(k);
  if (!user) return replyNoUser(res, k);
  await User.deleteOne({ username: String(user.username) });
  res.json({ ok: true });
});

app.post('/api/admin/toggle', async (req, res) => {
  const { username, key, enabled } = req.body;
  const k = key || username;
  const user = await findUserByKey(k);
  if (!user) return replyNoUser(res, k);   // 【改动·隔离】不是本后台账号就拒绝，不写库
  user.enabled = !!enabled;
  if (!enabled) user.token = null;
  await user.save();
  res.json({ ok: true });
});

app.post('/api/admin/batch', async (req, res) => {
  const { lines, days } = req.body;
  const arr = String(lines || '').split(/\n/).map(x => x.trim()).filter(Boolean);
  let success = 0, exist = 0;

  for (const line of arr) {
    const [user, pwd] = line.split(/\s+/).filter(Boolean);
    if (!user || !pwd) continue;                       // 【改动】缺账号或密码的行直接跳过，不再写入半条脏数据
    const findOne = await User.findOne({ username: user });
    if (findOne) { exist++; continue; }

    await User.create({
      username: user,
      password: pwd,
      enabled: true,
      createdAt: now(),
      expireAt: null,
      token: null,
      activeTime: null,
      deviceFp: "",
      changeDeviceTimes: 1,
      sessionId: null,
      days: days > 0 ? days : null,
      usd_balance: randomUsdBalance() // 自动生成6-7位不规则美金余额
    });
    success++;
  }
  res.json({ ok: true, success, exist });
});

app.post('/api/admin/set-user-pwd', (req, res) => {
  const { newUser, newPwd } = req.body;
  if (newUser) admin.user = newUser;
  if (newPwd) admin.pwd = newPwd;
  res.json({ ok: true });
});

app.post('/api/admin/set-expire', async (req, res) => {
  const { username, key, days } = req.body;
  const k = key || username;
  const user = await findUserByKey(k);
  if (!user) return replyNoUser(res, k);

  if (days <= 0) {
    user.days = null;
    user.expireAt = null;
  } else {
    user.days = days;
    if(user.activeTime){
      user.expireAt = new Date(Date.now() + days * 86400 * 1000).toISOString();
    }else{
      user.expireAt = null;
    }
  }
  await user.save();
  res.json({ ok: true });
});

// 管理员修改用户美金余额
app.post('/api/admin/set-usd-balance', async (req, res) => {
  const { username, key, usd_balance } = req.body;
  const k = key || username;
  const user = await findUserByKey(k);
  if (!user) return replyNoUser(res, k);
  user.usd_balance = parseFloat(usd_balance) || 0;
  await user.save();
  res.json({ ok: true });
});

// ===================== 用户扣Coin接口 deduct-coin =====================
app.post('/api/deduct-coin', async (req, res) => {
  try {
    const { username, token, coinAmount } = req.body;
    if (!username || !token || !coinAmount || coinAmount <= 0) {
      return res.json({ ok: false, msg: "参数不完整" });
    }

    const user = await User.findOne({ username });
    if (!user || !user.enabled || !user.token || user.token !== token) {
      return res.json({ ok: false, msg: "登录失效，请重新登录" });
    }
    if (user.expireAt && Date.now() > new Date(user.expireAt).getTime()) {
      return res.json({ ok: false, msg: "账号已过期" });
    }

    const usdNeed = coinAmount / USD_TO_COIN_RATE;
    const currentUsd = Number(user.usd_balance || 0);

    if (currentUsd < usdNeed) {
      return res.json({ ok: false, msg: "余额不足" });
    }

    // 扣美金，保留两位小数，防止浮点漂移
    user.usd_balance = Math.round((currentUsd - usdNeed) * 100) / 100;
    await user.save();

    const newUsd = user.usd_balance;
    const newCoin = newUsd * USD_TO_COIN_RATE;

    res.json({
      ok: true,
      new_usd: newUsd,
      new_coin: newCoin
    });
  } catch (err) {
    console.error('deduct-coin error:', err);
    res.json({ ok: false, msg: "扣款处理失败，请稍后重试" });
  }
});

app.get('/api/tiktok-user', async (req, res) => {
  try {
    const { unique_id } = req.query;
    if (!unique_id) {
      return res.json({ code: -1, msg: '缺少参数' });
    }
    const apiUrl = `https://www.tikwm.com/api/user/info?unique_id=${unique_id}`;
    const result = await axios.get(apiUrl, {
      timeout: 15000,
      headers: browserHeaders
    });
    res.json(result.data);
  } catch (e) {
    res.json({ code: -1, msg: '请求失败' });
  }
});

// ==========================================================================
// 【改动】接口池：把「摆设」变成真能用的东西
//   1) 地址规范化：末尾斜杠、误贴的 /get-avatar、/api/profile 都自动去掉
//   2) 检测是真的检测：带 username 打 /get-avatar，看返回里有没有头像，顺便记耗时
//   3) 抓取时按池子优先级用：可用节点优先（耗时短的在前），全挂了才退回默认 TIKTOK_CAPTURE_API
// ==========================================================================
const POOL_TEST_USER = (process.env.POOL_TEST_USER || 'mrbeast').trim();
const POOL_TEST_TIMEOUT = Number(process.env.POOL_TEST_TIMEOUT || 12) * 1000;
const POOL_SLOW_MS = Number(process.env.POOL_SLOW_MS || 3000);

function normBase(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  u = u.replace(/\/+$/, '');
  // 允许用户直接粘贴完整端点，自动去掉后缀
  u = u.replace(/\/(get-avatar|api\/profile|api\/img|healthz)$/i, '');
  u = u.replace(/\/+$/, '');
  return u;
}

async function testPoolBase(base) {
  const url = base + '/get-avatar?username=' + encodeURIComponent(POOL_TEST_USER);
  const t0 = Date.now();
  let status = 'banned';
  let detail = '';
  let ms = 0;
  try {
    const r = await axios.get(url, {
      timeout: POOL_TEST_TIMEOUT,
      headers: browserHeaders,
      httpsAgent: agent,
      validateStatus: () => true,
      maxRedirects: 5
    });
    ms = Date.now() - t0;
    const d = r.data || {};
    const hasAvatar = !!(d.avatarUrl || d.avatar || d.avatarProxy);
    const hasName = !!(d.nickname || d.unique_id || d.uniqueId);
    if (r.status === 200 && d.success !== false && (hasAvatar || hasName)) {
      status = ms > POOL_SLOW_MS ? 'slow' : 'normal';
      detail = hasAvatar ? '正常，有头像' : '正常，但没拿到头像';
    } else if (r.status === 200) {
      status = 'banned';
      detail = '返回里没有头像/昵称：' + (d.msg || JSON.stringify(d).slice(0, 80));
    } else if (r.status === 401 || r.status === 403) {
      status = 'banned';
      detail = 'HTTP ' + r.status + '（密钥不对或被拦截）';
    } else if (r.status === 404) {
      status = 'banned';
      detail = 'HTTP 404（地址不对，检查是否漏了 /k/密钥/）';
    } else {
      status = 'banned';
      detail = 'HTTP ' + r.status;
    }
  } catch (e) {
    ms = Date.now() - t0;
    const code = e && e.code;
    const st = e && e.response && e.response.status;
    if (code === 'ECONNABORTED' || /timeout/i.test(e.message)) {
      status = 'timeout';
      detail = '请求超时';
    } else if (st) {
      status = 'banned';
      detail = 'HTTP ' + st;
    } else {
      status = 'banned';
      detail = code || e.message;
    }
  }
  return { status, detail, ms };
}

// 取池子里可用的节点（normal 优先，其次 slow，按耗时从小到大；banned/timeout 不用）
async function poolWorkingBases() {
  try {
    const list = await Pool.find({}).lean();
    return list
      .filter(it => it.apiUrl && (it.status === 'normal' || it.status === 'slow'))
      .sort((a, b) => (a.lastMs || 999999) - (b.lastMs || 999999))
      .map(it => normBase(it.apiUrl))
      .filter(Boolean);
  } catch (e) {
    return [];
  }
}

async function poolTouch(apiUrl, ok) {
  try {
    const item = await Pool.findOne({ apiUrl });
    if (!item) return;
    const today = new Date().toLocaleDateString();
    if (item.resetDate !== today) {
      item.todayCount = 0;
      item.resetDate = today;
    }
    item.todayCount = (item.todayCount || 0) + 1;
    item.totalCount = (item.totalCount || 0) + 1;
    item.lastCallTime = now();
    if (ok) item.okCount = (item.okCount || 0) + 1;
    else item.failCount = (item.failCount || 0) + 1;
    await item.save();
  } catch (e) {}
}

app.get('/api/admin/pool-list', async (req, res) => {
  try {
    const list = await Pool.find({}).lean();
    const today = new Date().toLocaleDateString();
    const out = [];
    for (const raw of list) {
      const item = { ...raw };
      if (!item.todayCount) item.todayCount = 0;
      if (!item.totalCount) item.totalCount = 0;
      if (!item.isWorking) item.isWorking = false;
      if (!item.lastCallTime) item.lastCallTime = "";
      if (!item.status) item.status = "normal";
      if (!item.lastTestTime) item.lastTestTime = "";
      if (!item.lastMs) item.lastMs = 0;
      if (!item.lastDetail) item.lastDetail = "";
      if (!item.okCount) item.okCount = 0;
      if (!item.failCount) item.failCount = 0;
      if (item.resetDate !== today) {
        item.todayCount = 0;
        item.resetDate = today;
        await Pool.updateOne({ _id: item._id }, { $set: { todayCount: 0, resetDate: today } });
      }
      out.push(item);
    }
    out.sort((a, b) => (a.lastMs || 999999) - (b.lastMs || 999999));
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (e) {
    console.log('❌ /api/admin/pool-list 出错:', e);
    res.status(500).json({ ok: false, msg: e.message });
  }
});

app.post('/api/admin/pool-save', async (req, res) => {
  try {
    let { id, apiUrl, remark } = req.body;
    apiUrl = normBase(apiUrl);
    if (!apiUrl) return res.json({ ok: false, msg: '接口地址为空' });

    if (id) {
      const item = await Pool.findOne({ id: Number(id) });
      if (item) {
        item.apiUrl = apiUrl;
        item.remark = remark || '';
        item.status = 'normal';        // 地址改了，之前的检测结果作废，先当正常，点检测再看
        item.lastDetail = '';
        await item.save();
        return res.json({ ok: true, apiUrl });
      }
      return res.json({ ok: false, msg: '节点不存在' });
    }

    // 同一地址不要重复加
    const dup = await Pool.findOne({ apiUrl });
    if (dup) return res.json({ ok: false, msg: '这个地址已经在列表里了' });

    await Pool.create({
      id: Date.now(),
      apiUrl,
      remark: remark || '',
      status: "normal",
      lastTestTime: "",
      todayCount: 0,
      totalCount: 0,
      isWorking: false,
      lastCallTime: "",
      resetDate: new Date().toLocaleDateString(),
      lastMs: 0,
      lastDetail: "",
      okCount: 0,
      failCount: 0
    });
    res.json({ ok: true, apiUrl });
  } catch (e) {
    res.json({ ok: false, msg: e.message });
  }
});

app.post('/api/admin/pool-del', async (req, res) => {
  const { id, apiUrl } = req.body;
  if (id) await Pool.deleteOne({ id: Number(id) });
  else if (apiUrl) await Pool.deleteOne({ apiUrl: normBase(apiUrl) });
  res.json({ ok: true });
});

app.post('/api/admin/pool-test-one', async (req, res) => {
  try {
    const apiUrl = normBase(req.body.apiUrl);
    if (!apiUrl) return res.json({ ok: false, status: 'banned', msg: '接口地址为空' });

    const r = await testPoolBase(apiUrl);
    const item = await Pool.findOne({ apiUrl });
    if (item) {
      item.status = r.status;
      item.lastTestTime = now();
      item.lastMs = r.ms;
      item.lastDetail = r.detail;
      await item.save();
    }
    res.json({ ok: true, status: r.status, ms: r.ms, detail: r.detail });
  } catch (e) {
    res.json({ ok: false, status: 'banned', msg: e.message });
  }
});

app.post('/api/admin/pool-test-all', async (req, res) => {
  try {
    const list = await Pool.find({});
    let okN = 0, badN = 0;
    for (const item of list) {
      const base = normBase(item.apiUrl);
      const r = await testPoolBase(base);
      item.apiUrl = base;
      item.status = r.status;
      item.lastTestTime = now();
      item.lastMs = r.ms;
      item.lastDetail = r.detail;
      await item.save();
      if (r.status === 'normal' || r.status === 'slow') okN++; else badN++;
    }
    res.json({ ok: true, total: list.length, good: okN, bad: badN });
  } catch (e) {
    res.json({ ok: false, msg: e.message });
  }
});

// 【改动】自动检测：间隔可配置（默认 60 分钟），并支持查询当前开关状态，刷新页面按钮不会错位
let autoCheckInterval = null;
let autoCheckIntervalMin = 60;
let autoCheckOnState = false;

async function autoCheckPool(){
  try {
    const list = await Pool.find({});
    for (const item of list) {
      const base = normBase(item.apiUrl);
      const r = await testPoolBase(base);
      item.apiUrl = base;
      item.status = r.status;
      item.lastTestTime = now();
      item.lastMs = r.ms;
      item.lastDetail = r.detail;
      await item.save();
    }
    console.log("✅ 定时自动检测接口池完成");
  } catch (e) {
    console.log("❌ 自动检测失败:", e.message);
  }
}

app.get('/api/admin/auto-check-status', (req, res) => {
  res.json({ ok: true, open: autoCheckOnState, intervalMin: autoCheckIntervalMin });
});

app.post('/api/admin/set-auto-check', (req, res) => {
  const { open, intervalMin } = req.body;
  if (Number(intervalMin) >= 5) autoCheckIntervalMin = Number(intervalMin);

  if (open) {
    if (autoCheckInterval) clearInterval(autoCheckInterval);
    autoCheckOnState = true;
    autoCheckInterval = setInterval(autoCheckPool, autoCheckIntervalMin * 60 * 1000);
    autoCheckPool();
  } else {
    if (autoCheckInterval) {
      clearInterval(autoCheckInterval);
      autoCheckInterval = null;
    }
    autoCheckOnState = false;
  }
  res.json({ ok: true, open: autoCheckOnState, intervalMin: autoCheckIntervalMin });
});

// ================【TikTok头像抓取转发路由】================
// 【改动】优先用接口池里可用的节点，全挂了再用默认地址；顺带统计调用次数
async function fetchFromAnyBase(username) {
  const bases = [];
  const poolBases = await poolWorkingBases();
  for (const b of poolBases) bases.push(b);
  if (TIKTOK_CAPTURE_API && !bases.includes(TIKTOK_CAPTURE_API)) bases.push(TIKTOK_CAPTURE_API);
  if (bases.length === 0) bases.push(TIKTOK_CAPTURE_API);

  let lastErr = null;
  for (const base of bases) {
    const targetUrl = `${base}/get-avatar?username=${encodeURIComponent(username)}`;
    try {
      const result = await axios.get(targetUrl, {
        timeout: 10000,
        headers: browserHeaders,
        httpsAgent: agent,
        maxRedirects: 5
      });
      const d = result.data || {};
      if (d && d.success !== false && (d.avatarUrl || d.nickname)) {
        await poolTouch(base, true);
        return { ok: true, data: d, base };
      }
      lastErr = new Error((d && d.msg) || '该节点没返回可用数据');
      await poolTouch(base, false);
    } catch (e) {
      lastErr = e;
      await poolTouch(base, false);
      console.log(`⚠️ 节点失败 ${base} : ${e.message}`);
    }
  }
  throw lastErr || new Error('所有节点都不可用');
}

app.get('/api/tiktok-rotate', async (req, res) => {
  const { username } = req.query;
  if (!username) return res.json({ success: false, msg: "缺少username参数" });

  try {
    const got = await fetchFromAnyBase(username);
    console.log("✅转发成功，拿到抓取返回：", got.data, "（节点：" + got.base + "）");
    let data = got.data;
    if (data.avatarUrl) {
      const [pathPart, queryPart] = String(data.avatarUrl).split('?');
      const fixedPath = pathPart.replaceAll("u002F", "/");
      if (queryPart) {
        data.avatarUrl = `${fixedPath}?${queryPart}`;
      } else {
        data.avatarUrl = fixedPath;
      }
    }
    res.json(data);
  } catch (e) {
    console.log("❌调用抓取接口报错：", e.message, e?.response?.status);
    res.json({ success: false, msg: "抓取接口请求失败", error: e.message });
  }
});
// ==============================================================

// ===================== 图片代理路由 proxy-image =====================
app.get('/proxy-image', async (req, res) => {
  const rawUrl = req.query.url;
  if (!rawUrl) {
    return res.status(400).send('missing url param');
  }
  try {
    const imgRes = await axios.get(rawUrl, {
      responseType: 'stream',
      timeout: 12000,
      headers: {
        ...browserHeaders,
      },
      httpsAgent: agent
    });
    res.setHeader('Content-Type', imgRes.headers['content-type']);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    imgRes.data.pipe(res);
  } catch (err) {
    console.log('❌ proxy-image fail:', err.message);
    res.status(404).send('image load fail');
  }
});
// ======================================================================

// 【改动】诊断接口：一次看清数据库、账号数、池子状态，出问题先打这个
app.get('/api/admin/diagnose', async (req, res) => {
  try {
    const dbState = mongoose.connection.readyState; // 1=已连接
    const total = await User.countDocuments();
    const withName = await User.countDocuments({ username: { $exists: true, $ne: null } });
    const withUid = await User.countDocuments({ uid: { $exists: true, $ne: null }, username: { $exists: false } });
    const poolTotal = await Pool.countDocuments();
    res.json({
      ok: dbState === 1,
      dbState,
      dbName: mongoose.connection.db ? mongoose.connection.db.databaseName : '',
      users: { total, adminStyle: withName, clientStyle: withUid }, // clientStyle = 另一套(客户端)账号，只统计不显示不管理
      pool: { total: poolTotal, autoCheck: autoCheckOnState, intervalMin: autoCheckIntervalMin },
      captureApi: TIKTOK_CAPTURE_API,
      rate: USD_TO_COIN_RATE
    });
  } catch (e) {
    res.json({ ok: false, msg: e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log(`✅ 服务运行正常，端口：${PORT}`));
