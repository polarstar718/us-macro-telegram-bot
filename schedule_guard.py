"""
브리핑 발송 중복 방지 및 지연 크론 오발송 차단 가드 모듈 (Schedule Guard)
- sent_log.json을 통해 당일(또는 금주) 이미 발송된 브리핑의 중복 발송을 원천 차단
- GitHub Actions 자체 schedule 크론이 수 시간~23시간 지연되어 엉뚱한 시각(새벽/저녁)에 실행될 때
  허용 시간대(Time Window)를 벗어난 지연 실행을 자동으로 차단하여 오발송·조기발송 방지
- 외부 정시 트리거(Google Apps Script -> workflow_dispatch)와 GitHub 백업 크론을 안전하게 병행 지원
"""

import argparse
import datetime
import json
import logging
import os
import sys

KST = datetime.timezone(datetime.timedelta(hours=9))
SENT_LOG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sent_log.json")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S"
)
logger = logging.getLogger("ScheduleGuard")


def get_period_key(mode, now_kst=None):
    """모드별 발송 주기 키 반환 (daily/kr: YYYY-MM-DD, weekly: YYYY-Www)"""
    if now_kst is None:
        now_kst = datetime.datetime.now(KST)
    if mode == "weekly":
        iso_year, iso_week, _ = now_kst.isocalendar()
        return f"{iso_year}-W{iso_week:02d}"
    return now_kst.strftime("%Y-%m-%d")


def load_sent_log():
    if not os.path.exists(SENT_LOG_FILE):
        return {}
    try:
        with open(SENT_LOG_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception as e:
        logger.warning(f"sent_log.json 로드 실패 ({e})")
        return {}


def save_sent_log(data):
    try:
        with open(SENT_LOG_FILE, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
    except Exception as e:
        logger.error(f"sent_log.json 저장 실패: {e}")


def is_already_sent(mode, now_kst=None):
    """해당 주기(오늘/이번 주)에 이미 발송 완료되었는지 확인"""
    if mode in ("sync", "healthcheck"):
        return False
    log = load_sent_log()
    period_key = get_period_key(mode, now_kst)
    return log.get(mode) == period_key


def mark_sent(mode, now_kst=None):
    """정기 브리핑 발송 성공 시 sent_log.json에 발송 완료 이력 기록"""
    if now_kst is None:
        now_kst = datetime.datetime.now(KST)
    log = load_sent_log()
    period_key = get_period_key(mode, now_kst)
    log[mode] = period_key
    log["updated_at_kst"] = now_kst.strftime("%Y-%m-%d %H:%M:%S")
    save_sent_log(log)
    logger.info(f"🔒 [발송 잠금 기록] mode={mode}, period={period_key} ({log['updated_at_kst']} KST)")


def is_within_backup_schedule_window(mode, now_kst=None):
    """
    GitHub Actions 자체 schedule 크론(백업용)이 허용된 정상 시간대 안에 들어왔는지 검증
    - 12시간~23시간 지연된 GitHub 크론이 다음 날 새벽이나 저녁에 엉뚱하게 발송하는 사고를 원천 방지
    - weekday(): 월=0, 화=1, 수=2, 목=3, 금=4, 토=5, 일=6
    """
    if now_kst is None:
        now_kst = datetime.datetime.now(KST)
    wd = now_kst.weekday()
    hhmm = now_kst.hour * 100 + now_kst.minute

    if mode == "daily":
        # 미국장 브리핑 (화~토 06:40 목표): 백업 크론은 화~토 06:35 ~ 11:00 KST 사이만 허용
        return wd in (1, 2, 3, 4, 5) and (635 <= hhmm <= 1100)
    if mode == "kr":
        # 한국장 브리핑 (월~금 16:10 목표): 백업 크론은 월~금 16:05 ~ 20:00 KST 사이만 허용
        return wd in (0, 1, 2, 3, 4) and (1605 <= hhmm <= 2000)
    if mode == "weekly":
        # 주간 결산 (일 19:30 목표): 백업 크론은 일요일 19:20 ~ 23:59 KST 사이만 허용
        return wd == 6 and (1920 <= hhmm <= 2359)
    if mode == "sync":
        # 구독자 동기화는 가볍고 멱등하므로 언제든 허용
        return True
    return True


def _write_github_output(should_run, reason):
    gh_out = os.getenv("GITHUB_OUTPUT")
    if gh_out:
        try:
            with open(gh_out, "a", encoding="utf-8") as f:
                f.write(f"should_run={'true' if should_run else 'false'}\n")
                f.write(f"skip_reason={reason}\n")
        except Exception as e:
            logger.warning(f"GITHUB_OUTPUT 기록 실패: {e}")


def check_preflight(mode, event="workflow_dispatch", force=False):
    now_kst = datetime.datetime.now(KST)
    period_key = get_period_key(mode, now_kst)

    if force:
        logger.info(f"⚡ [강제 실행 모드] mode={mode}, event={event}, now={now_kst.strftime('%Y-%m-%d %H:%M KST')} -> 실행 진행")
        _write_github_output(True, "forced")
        return True

    # 1. 당일/금주 중복 발송 잠금 검사
    if is_already_sent(mode, now_kst):
        msg = f"already_sent_{period_key}"
        logger.info(f"⏭️ [중복 발송 차단] '{mode}' 브리핑은 이번 주기({period_key})에 이미 발송 완료되어 스킵합니다.")
        _write_github_output(False, msg)
        return False

    # 2. GitHub 자체 schedule 크론의 극심한 지연 오발송 차단 (허용 시간대 검증)
    if event == "schedule" and not is_within_backup_schedule_window(mode, now_kst):
        msg = f"outside_window_{now_kst.strftime('%Y%m%d_%H%M')}"
        logger.info(
            f"⏭️ [지연 크론 차단] GitHub schedule 백업 크론('{mode}')이 허용 시간대를 벗어난 "
            f"{now_kst.strftime('%Y-%m-%d %H:%M KST')}에 지연 실행되어 오발송 방지를 위해 스킵합니다."
        )
        _write_github_output(False, msg)
        return False

    logger.info(f"✅ [실행 승인] mode={mode}, event={event}, period={period_key}, now={now_kst.strftime('%Y-%m-%d %H:%M KST')}")
    _write_github_output(True, "approved")
    return True


def main():
    parser = argparse.ArgumentParser(description="Briefing Schedule Guard")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_check = sub.add_parser("check", help="Preflight check before running briefing")
    p_check.add_argument("--mode", required=True, choices=["daily", "kr", "weekly", "sync", "healthcheck"])
    p_check.add_argument("--event", default="workflow_dispatch")
    p_check.add_argument("--force", action="store_true")

    p_mark = sub.add_parser("mark", help="Mark mode as sent for current period")
    p_mark.add_argument("--mode", required=True, choices=["daily", "kr", "weekly", "sync", "healthcheck"])

    args = parser.parse_args()
    if args.cmd == "check":
        check_preflight(args.mode, event=args.event, force=args.force)
    elif args.cmd == "mark":
        mark_sent(args.mode)


if __name__ == "__main__":
    main()
