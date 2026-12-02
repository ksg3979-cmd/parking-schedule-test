// 공개 주차 화면의 빈자리 숫자를 읽어 data/parking/readings.jsonl 에 적는다. 같은 시에는 한 번만, 막히면 그날은 멈춘다.
import * as fs from 'fs';
import * as path from 'path';
import { chromium } from 'playwright';

const URL = 'https://parking.cjuc.or.kr/main';
const LOT = '율량동 주차타워';
const DIR = path.join(process.cwd(), 'data', 'parking');
const READINGS = path.join(DIR, 'readings.jsonl');
const LAST_ERROR = path.join(DIR, 'last-error.json');
const RESTRICT = /비정상 동작|비정상 접속|이용 제한|보호조치|잠시 후 다시 시도|ACCESS_DENIED|권한이 존재하지 않습니다/;
const RETRY_WAIT_MS = [60_000, 90_000];

function kst(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const g = t => p.find(x => x.type === t)?.value ?? '';
  return { date: `${g('year')}-${g('month')}-${g('day')}`, time: `${g('hour')}:${g('minute')}` };
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
}

function fail(reason, stop = false) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(LAST_ERROR, JSON.stringify({ at: new Date().toISOString(), date: kst().date, reason, stop, where: 'cloud' }, null, 2), 'utf8');
  console.log(`RESULT:${JSON.stringify({ ok: false, reason, stop })}`);
  process.exitCode = 1;
}

async function attempt() {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (e) {
    return { ok: false, reason: `브라우저를 열지 못했어요: ${String(e?.message ?? e).split('\n')[0]}` };
  }
  try {
    const page = await (await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' })).newPage();
    await page.route('**/*', r => (['GET', 'HEAD', 'OPTIONS'].includes(r.request().method()) ? r.continue() : r.fulfill({ status: 200, body: '' })));
    const res = await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    if (!res || res.status() >= 400) {
      const code = res?.status();
      const blocked = code !== undefined && [401, 403, 429].includes(code);
      return { ok: false, reason: `포털이 응답하지 않았어요 (상태 ${code ?? '없음'}).`, stop: blocked, retry: !blocked };
    }
    const text = String(await page.evaluate('document.body.innerText'));
    if (RESTRICT.test(text)) return { ok: false, reason: '포털이 접속을 제한하는 문구를 보여 줬어요. 오늘은 멈춥니다.', stop: true };

    const found = await page.evaluate(`(() => {
      const item = [...document.querySelectorAll('.parking-lot-item')].find(el => el.querySelector('.parking-lot-name')?.textContent?.trim() === ${JSON.stringify(LOT)});
      if (!item) return null;
      const n = sel => item.querySelector(sel)?.textContent?.replace(/[^0-9]/g, '') ?? '';
      const status = [...item.querySelectorAll('span, p, div')].map(e => e.childElementCount === 0 ? e.textContent.trim() : '').find(t => /^(여유|보통|혼잡|만차)$/.test(t)) ?? null;
      return { available: n('.current-count .count-num'), total: n('.total-count .count-num'), status };
    })()`);
    if (!found) return { ok: false, reason: `첫 화면에서 '${LOT}'을 찾지 못했어요 (화면 구조가 바뀌었을 수 있어요).` };
    const available = Number(found.available), total = Number(found.total);
    if (found.available === '' || found.total === '' || !Number.isInteger(available) || !Number.isInteger(total)) return { ok: false, reason: '숫자를 읽지 못했어요.' };
    if (available < 0 || total < 0 || available > total) return { ok: false, reason: `이상한 숫자예요 (가능 ${available} / 전체 ${total}). 기록하지 않았어요.` };

    const { date, time } = kst();
    const reading = { lot: LOT, date, time, readAt: new Date().toISOString(), total, available, status: found.status, sourceTime: null, source: URL, via: 'cloud' };
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(READINGS, JSON.stringify(reading) + '\n', 'utf8');
    fs.rmSync(LAST_ERROR, { force: true });
    console.log(`✅ ${date} ${time} ${LOT} 가능 ${available} / 전체 ${total}${found.status ? ` (${found.status})` : ''}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `읽지 못했어요: ${String(e?.message ?? e).split('\n')[0]}`, retry: true };
  } finally {
    await browser.close();
  }
}

(async () => {
  const { date, time } = kst();
  const hour = time.slice(0, 2);
  // 오늘 이미 "멈춤"이 났으면 오늘은 더 부르지 않는다
  try {
    const le = JSON.parse(fs.readFileSync(LAST_ERROR, 'utf8'));
    if (le.stop && le.date === date) { console.log(`⛔ 오늘(${date}) 이미 포털이 막아서 멈췄어요. 내일 다시 읽어요.`); return; }
  } catch { /* 없으면 계속 */ }
  // 이번 시에 이미 읽었으면 끝
  if (readLines(READINGS).some(r => r.date === date && String(r.time).slice(0, 2) === hour)) {
    console.log(`이미 ${date} ${hour}시를 읽었어요. 다시 읽지 않아요.`);
    return;
  }
  for (let i = 0; ; i++) {
    const r = await attempt();
    if (r.ok) return;
    if (!(r.retry && i < RETRY_WAIT_MS.length)) return fail(r.reason, r.stop ?? false);
    console.log(`⏳ ${r.reason} — ${RETRY_WAIT_MS[i] / 1000}초 뒤 다시 (${i + 1}/${RETRY_WAIT_MS.length})`);
    await new Promise(res => setTimeout(res, RETRY_WAIT_MS[i]));
  }
})();
