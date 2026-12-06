# JARVIS Gmail 실제 연결 테스트 (Windows PowerShell 5.1 이상)
# 실행: powershell -ExecutionPolicy Bypass -File scripts\gmail-test.ps1
# 액세스 토큰은 화면에 표시되지 않고 이 창 안에서만 사용됩니다. 채팅에 붙여넣지 마세요.
# 메일 발송은 하지 않습니다. 초안(임시보관함) 작성까지만 테스트합니다.

$ErrorActionPreference = 'Stop'
$base = Read-Host 'JARVIS 서버 주소 (예: https://xxxx.onrender.com 또는 http://localhost:3001)'
$base = $base.TrimEnd('/')
$sec = Read-Host 'APP_ACCESS_TOKEN (없으면 Enter)' -AsSecureString
$token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
$h = @{}
if ($token) { $h['x-access-token'] = $token }

function Invoke-Jarvis($method, $path, $body) {
  $json = if ($body) { $body | ConvertTo-Json -Depth 5 -Compress } else { '{}' }
  try {
    if ($method -eq 'GET') { return Invoke-RestMethod "$base$path" -Headers $h }
    return Invoke-RestMethod "$base$path" -Method Post -Headers $h -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json))
  } catch {
    $msg = $_.ErrorDetails.Message
    if ($msg) { return ($msg | ConvertFrom-Json) }
    throw
  }
}

function Connect-Gmail($scopes) {
  for ($i = 0; $i -lt 2; $i++) {
    $r = Invoke-Jarvis POST '/api/connectors/gmail/connect' @{ scopes = $scopes }
    if ($r.ok) { Write-Host "[OK] Gmail 연결됨 (권한: $($scopes -join ', '))" -ForegroundColor Green; return $true }
    if ($r.code -ne 'auth_required') { Write-Host "[실패] $($r.error)" -ForegroundColor Red; return $false }
    Write-Host '브라우저에서 Google 로그인과 권한 승인을 완료하세요.' -ForegroundColor Yellow
    Start-Process $r.authUrl
    Read-Host '"Google 연결 완료" 화면이 보이면 Enter'
  }
  return $false
}

Write-Host "`n1) 서버 설정 확인"
$s = Invoke-Jarvis GET '/api/connectors/status'
Write-Host ("   Google 설정: {0}, 토큰 저장: {1}" -f $s.google.configured, $s.google.tokenStorage)
if (-not $s.google.configured) { Write-Host '   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REDIRECT_URI 환경변수를 먼저 등록하세요.' -ForegroundColor Red; exit 1 }

Write-Host "`n2) 읽기 권한으로 연결"
if (-not (Connect-Gmail @('read'))) { exit 1 }

Write-Host "`n3) 최근 메일 조회"
$r = Invoke-Jarvis POST '/api/connectors/execute' @{ connector = 'gmail'; capability = 'search_mail'; args = @{ max = 3 } }
$r.results | ForEach-Object { Write-Host "   $($_.status): $($_.summary)$($_.error)" }
$first = @($r.results[0].data)[0]
$r.results[0].data | ForEach-Object { Write-Host "   - $($_.date) | $($_.from) | $($_.subject)" }

Write-Host "`n4) 검색 (is:unread)"
$r = Invoke-Jarvis POST '/api/connectors/execute' @{ connector = 'gmail'; capability = 'search_mail'; args = @{ query = 'is:unread'; max = 3 } }
$r.results | ForEach-Object { Write-Host "   $($_.status): $($_.summary)$($_.error)" }

if ($first) {
  Write-Host "`n5) 메일 읽기"
  $r = Invoke-Jarvis POST '/api/connectors/execute' @{ connector = 'gmail'; capability = 'read_mail'; args = @{ id = $first.id } }
  $r.results | ForEach-Object { Write-Host "   $($_.status): $($_.summary)$($_.error)" }
}

Write-Host "`n6) 초안 작성 (발송하지 않음)"
$to = Read-Host '초안의 받는 사람 주소 (본인 Gmail 권장, 건너뛰려면 Enter)'
if ($to) {
  if (-not (Connect-Gmail @('read', 'write'))) { exit 1 }
  $r = Invoke-Jarvis POST '/api/connectors/execute' @{ connector = 'gmail'; capability = 'draft_mail'; args = @{ to = $to; subject = 'JARVIS 테스트 초안'; body = 'JARVIS Gmail 연결 테스트로 만든 초안입니다. 발송되지 않았습니다.' } }
  if ($r.results[0].code -eq 'auth_required') {
    Start-Process $r.results[0].authUrl
    Read-Host '추가 권한 승인 후 Enter'
    $r = Invoke-Jarvis POST '/api/connectors/execute' @{ connector = 'gmail'; capability = 'draft_mail'; args = @{ to = $to; subject = 'JARVIS 테스트 초안'; body = 'JARVIS Gmail 연결 테스트로 만든 초안입니다. 발송되지 않았습니다.' } }
  }
  $r.results | ForEach-Object { Write-Host "   $($_.status): $($_.summary)$($_.error)" }
  Write-Host '   Gmail 임시보관함에서 초안을 확인하세요.'
}
Write-Host "`n완료. 위 결과 전체를 복사해 Claude에게 보내 주세요 (토큰은 표시되지 않습니다)."
