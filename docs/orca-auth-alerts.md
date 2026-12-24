# orcad 인증 장애 알림

[서버 설정](orca-auth-maintenance.md)에 따라 `ORCA_AUTH_MAINTENANCE=1`을 지정하세요.

기본값은 꺼짐입니다. 프로필을 실행하는 서버 운영자가 본인과 봇의 비공개 대화에서 사용할 양의 숫자 사용자 ID와 선택 사항인 토픽 ID를 직접 확인합니다. 다른 사용자나 그룹을 대상으로 지정하지 마세요. 수신이나 페어링을 시작하지 않으므로 소유자 ID의 실제 신원은 운영자가 확인해야 합니다.

## 설정

POSIX 호스트에서 저장소 밖의 본인 전용 디렉터리(0700)에 현재 서비스 사용자 소유의 일반 파일(0600, 최대 4096바이트)을 만듭니다. 아래 예시의 토큰과 숫자를 현지에서 바꿉니다. 기본 대화로 보내려면 `messageThreadId`를 생략합니다.

```json
{
  "botToken": "<봇 토큰>",
  "ownerUserId": 500001,
  "messageThreadId": 77
}
```

orcad 시작 환경에 파일의 절대 경로만 지정합니다.

```sh
export ORCA_AUTH_ALERTS_CONFIG="$HOME/.config/orca-private/alerts.json"
```

기존 Telegram 키 저장소나 봇 세션은 사용하지 않습니다. Telegram Bot API의 공식 주소로 `sendMessage`만 호출하며 리디렉션과 그룹 ID를 거부합니다. 토픽 전송 실패 시 기본 대화로 우회하지 않습니다. Windows에서는 파일 소유권과 모드 검사를 지원할 때까지 꺼 두세요.

## 호스트 연결

프로필 잠금을 보유한 orcad에서 `const alerts = createAuthAlerts(host, monitor)`로 생성합니다. 호출별 오류를 분리하고 조건이 유지되는 동안 다음 분에 같은 장애 ID로 재시도합니다.

- 최초 거절과 미해결 목록 처리 때 `await alerts.notify(incident, 'rejected')`를 호출합니다.
- 보안 설정 원복을 확인하지 못하면 즉시 `await alerts.notify(incident, 'restore-required')`를 호출합니다. 인증 해소와 무관하게 원복 확인까지 재시도합니다.
- 현재 미해결인 장애에 한해 `await alerts.notify(incident, 'unresolved')`를 호출합니다. 최초 거절 후 10분부터 매 시도 `monitor.verify`로 다시 확인합니다. 미확정이면 보류하며 성공 판정이면 해당 장애의 지연 알림을 닫습니다. 해결 또는 등록 해제된 장애는 목록에서 제외하고 재발 시 새 ID를 발급합니다.

Codex 계정은 Orca에서 지정한 표시 이름으로, 없으면 이메일의 `@` 앞부분으로 표시합니다. 이미 삭제된 계정은 관리 계정 ID를 UTF-8로 SHA-256 해시한 앞 10자리(16진수)로 표시합니다. 전체 이메일 주소는 보내지 않습니다. Antigravity는 기본 계정으로 표시합니다. 시간은 한국 표준시입니다. 프로필의 `stateDir/alerts`에는 장애 ID와 종류를 해시한 파일명으로 성공 또는 해소 시각만 원자적으로 저장합니다. 정상 재시작 후 같은 알림은 다시 보내지 않습니다. Telegram이 수락한 뒤 응답 유실이나 기록 전 강제 종료가 발생하면 재시도에서 중복될 수 있습니다.
