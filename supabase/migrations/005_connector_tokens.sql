-- 선택: 앱 연결(OAuth) 토큰 영구 저장용 새 테이블. 기존 테이블과 데이터는 변경하지 않습니다.
-- 실행하지 않으면 토큰은 서버 메모리에만 있어 서버 재시작(Render 무료 절전 포함) 후 다시 로그인해야 합니다.
-- 토큰은 서버에서 CONNECTOR_TOKEN_KEY로 암호화된 값만 저장됩니다.
create table if not exists public.connector_tokens (
  user_id text not null,
  provider text not null,
  data text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

alter table public.connector_tokens enable row level security;
-- 정책 없음: anon/authenticated는 접근 불가, 서버의 service_role만 접근합니다.
grant select, insert, update, delete on public.connector_tokens to service_role;
