/**
 * ==============================================================================
 * [미국·한국 증시 텔레그램 브리핑 정시 발송 스케줄러 — Google Apps Script]
 * ==============================================================================
 * 역할:
 *   GitHub Actions 자체 cron의 수 시간~23시간 대기열 지연을 우회하여,
 *   GitHub REST API(workflow_dispatch)를 매일 정확한 KST 시각(±1분 이내)에 호출합니다.
 *   PC가 꺼져 있어도 Google 클라우드에서 24시간 무료로 안정 동작합니다.
 *
 * 발송 스케줄 (한국 시간 KST 기준):
 *   - 화~토 06:38 : 미국 증시 데일리 브리핑 (렌더링·발송 약 1분 30초 소요 -> 06:40 정시 도착!)
 *   - 월~금 16:08 : 한국 증시 마감 브리핑   (렌더링·발송 약 1분 30초 소요 -> 16:10 정시 도착!)
 *   - 일요일 19:28 : 주간 특징주 & 캘린더   (렌더링·발송 약 2분 소요      -> 19:30 정시 도착!)
 *   - 월·토 21:00 : 신규 구독자 동기화      (초경량 실행 ~15초)
 *
 * 최초 설정 방법 (2분 완료):
 *   1. https://script.google.com 접속 -> [새 프로젝트] 생성
 *   2. 기존 코드를 모두 지우고 이 파일 전체를 복사해 붙여넣기 후 저장(Ctrl+S)
 *   3. 좌측 메뉴 [프로젝트 설정(톱니바퀴)] -> 맨 아래 [스크립트 속성] -> [스크립트 속성 추가]
 *        - 속성: GITHUB_TOKEN
 *        - 값  : 발급한 GitHub Fine-Grained PAT (Actions: Read and write 권한)
 *      (선택) 실패 시 관리자 텔레그램 알림을 받으려면 아래 속성도 추가 가능:
 *        - 속성: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID
 *   4. 상단 함수 드롭다운에서 `setupExactTriggers` 선택 후 [실행] 클릭 (권한 승인 1회)
 *   5. (선택 확인) 함수 드롭다운에서 `testSyncNow` 선택 후 [실행] -> GitHub Actions에 즉시 뜨는지 확인!
 * ==============================================================================
 */

const GITHUB_OWNER = 'polarstar718';
const GITHUB_REPO = 'us-macro-telegram-bot';
const WORKFLOW_FILE = 'schedule.yml';
const TARGET_BRANCH = 'main';

// 정시 도착을 위해 GitHub Actions 실행 소요시간(~1.5~2분)을 감안해 2분 앞당겨 호출
const SCHEDULE_RULES = [
  // dayOfWeek: 0=일, 1=월, 2=화, 3=수, 4=목, 5=금, 6=토 (KST 기준)
  { handler: 'runUSDailyBriefing', days: [2, 3, 4, 5, 6], hour: 6,  minute: 38, label: '미국 증시 데일리 (06:40 도착)' },
  { handler: 'runKRClosingBriefing', days: [1, 2, 3, 4, 5], hour: 16, minute: 8,  label: '한국 증시 마감 (16:10 도착)' },
  { handler: 'runWeeklyBriefing',    days: [0],             hour: 19, minute: 28, label: '주간 특징주·캘린더 (19:30 도착)' },
  { handler: 'runSubscriberSync',    days: [1, 6],          hour: 21, minute: 0,  label: '신규 구독자 동기화 (21:00)' }
];

const ONE_SHOT_HANDLERS = SCHEDULE_RULES.map(r => r.handler);

/**
 * [최초 1회 실행] 매일 자정(00:00~01:00 KST) 정시 예약 플래너를 등록하고,
 * 오늘 남은 일정도 즉시 예약합니다.
 */
function setupExactTriggers() {
  // 기존 트리거 전체 정리 (중복 방지)
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));

  // 매일 00:00~01:00 KST 사이에 오늘의 정밀 1회성 트리거(at)를 생성하는 마스터 플래너 등록
  ScriptApp.newTrigger('planTodayExactTriggers')
    .timeBased()
    .inTimezone('Asia/Seoul')
    .everyDays(1)
    .atHour(0)
    .create();

  // 오늘 남은 일정 즉시 등록
  planTodayExactTriggers();

  Logger.log('✅ 정시 스케줄러 설정이 완료되었습니다! (매일 자정 자동 갱신 + 오늘 남은 일정 예약 완료)');
}

/**
 * [매일 자정 자동 실행] 오늘(KST) 요일에 해당하는 정확한 시각(분 단위 고정)의 1회성 트리거 생성
 * - Google Apps Script의 .at(Date) 트리거는 ±15분 오차가 있는 atHour()와 달리 ±0~1분 정밀도로 실행됩니다.
 */
function planTodayExactTriggers() {
  // 기존 만료되었거나 남은 1회성 트리거 청소
  ScriptApp.getProjectTriggers().forEach(t => {
    if (ONE_SHOT_HANDLERS.indexOf(t.getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(t);
    }
  });

  const now = new Date();
  const tz = 'Asia/Seoul';
  const y = Number(Utilities.formatDate(now, tz, 'yyyy'));
  const m = Number(Utilities.formatDate(now, tz, 'MM'));
  const d = Number(Utilities.formatDate(now, tz, 'dd'));
  // KST 요일 계산 (0=일, 1=월, ..., 6=토)
  const kstMidnightUtc = new Date(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T00:00:00+09:00`);
  const dayOfWeek = Number(Utilities.formatDate(kstMidnightUtc, tz, 'u')) % 7;

  let created = 0;
  SCHEDULE_RULES.forEach(rule => {
    if (rule.days.indexOf(dayOfWeek) === -1) return;

    const hh = String(rule.hour).padStart(2, '0');
    const mm = String(rule.minute).padStart(2, '0');
    const targetTime = new Date(
      `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${hh}:${mm}:00+09:00`
    );

    // 아직 지나지 않은 오늘 일정만 예약 (1분 이상 여유가 있을 때)
    if (targetTime.getTime() > now.getTime() + 60 * 1000) {
      ScriptApp.newTrigger(rule.handler)
        .timeBased()
        .at(targetTime)
        .create();
      Logger.log(`📅 예약 완료: ${rule.label} -> ${Utilities.formatDate(targetTime, tz, 'yyyy-MM-dd HH:mm:ss')} KST`);
      created++;
    }
  });

  Logger.log(`✅ 오늘(${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}, 요일=${dayOfWeek}) 정시 트리거 ${created}건 예약 완료`);
}

// ==============================================================================
// 각 브리핑 모드별 트리거 핸들러
// ==============================================================================
function runUSDailyBriefing()   { dispatchGitHubWorkflow('daily'); }
function runKRClosingBriefing() { dispatchGitHubWorkflow('kr'); }
function runWeeklyBriefing()    { dispatchGitHubWorkflow('weekly'); }
function runSubscriberSync()    { dispatchGitHubWorkflow('sync'); }

/**
 * [연결 테스트용] 구독자에게 스팸 없이 경량 sync 모드만 즉시 1회 호출해 연동 확인
 */
function testSyncNow() {
  dispatchGitHubWorkflow('sync');
}

/**
 * GitHub Actions workflow_dispatch REST API 즉시 호출 (최대 3회 자동 재시도)
 */
function dispatchGitHubWorkflow(mode) {
  const props = PropertiesService.getScriptProperties();
  const token = (props.getProperty('GITHUB_TOKEN') || '').trim();
  if (!token) {
    const msg = '❌ [브리핑 스케줄러 오류] 스크립트 속성(GITHUB_TOKEN)이 설정되지 않았습니다.';
    Logger.log(msg);
    notifyAdminTelegram(msg);
    throw new Error(msg);
  }

  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
  const payload = {
    ref: TARGET_BRANCH,
    inputs: {
      mode: mode
    }
  };

  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  let lastCode = 0;
  let lastBody = '';

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = UrlFetchApp.fetch(url, options);
      lastCode = res.getResponseCode();
      lastBody = res.getContentText();

      if (lastCode === 204) {
        Logger.log(`🚀 GitHub Actions 즉시 실행 성공! (mode=${mode}, attempt=${attempt})`);
        return;
      }

      // 토큰 만료/권한 오류(401/403)는 재시도 없이 즉시 알림
      if (lastCode === 401 || lastCode === 403) {
        const authErr = `⚠️ [브리핑 정시 스케줄러 경고]\nGitHub 토큰 인증 실패 (HTTP ${lastCode}, mode=${mode}).\nApps Script의 GITHUB_TOKEN 만료 여부를 확인해 주세요.`;
        Logger.log(authErr + '\n' + lastBody);
        notifyAdminTelegram(authErr);
        return;
      }

      Logger.log(`⚠️ 재시도 ${attempt}/3 (HTTP ${lastCode}): ${lastBody}`);
    } catch (e) {
      lastBody = String(e);
      Logger.log(`⚠️ 네트워크 예외 재시도 ${attempt}/3: ${lastBody}`);
    }
    Utilities.sleep(attempt * 5000);
  }

  const failMsg = `❌ [브리핑 스케줄러 호출 실패] mode=${mode}, HTTP=${lastCode}\n${lastBody.slice(0, 200)}`;
  Logger.log(failMsg);
  notifyAdminTelegram(failMsg);
}

/**
 * (선택) 스크립트 속성에 TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID를 넣으면 오류 발생 시 관리자 텔레그램 알림
 */
function notifyAdminTelegram(text) {
  try {
    const props = PropertiesService.getScriptProperties();
    const botToken = (props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
    const chatId = (props.getProperty('TELEGRAM_CHAT_ID') || '').trim();
    if (!botToken || !chatId) return;

    UrlFetchApp.fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ chat_id: chatId, text: text }),
      muteHttpExceptions: true
    });
  } catch (e) {
    Logger.log('텔레그램 알림 전송 중 예외: ' + e);
  }
}
