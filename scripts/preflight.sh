#!/usr/bin/env bash
# 改完前端/插件后，报「好了」之前先跑这个。四条都过才算完。
set -u
cd "$(dirname "$0")/.."
fail=0

echo "① 重复的 class 名"
dups=$(grep -oE 'className="[a-z][a-z0-9 -]*"' src -r 2>/dev/null | sed 's/.*className="//;s/"$//' | tr ' ' '\n' | sort | uniq -d)
[ -n "$dups" ] && echo "   （参考）这些名字在多处用到，逐个人工确认不是撞车：$dups" || echo "   ok"

echo "② 语法与构建"
node --check lib/index.js && node --check lib/client.js && pnpm build >/tmp/wb-build.log 2>&1 \
  && echo "   ok" || { echo "   ✗ 构建失败，看 /tmp/wb-build.log"; fail=1; }

echo "③ 面板能不能打开"
# 首选真面板：DSH 本体自己 serve /workbench/（插件 host 就跑在里面，接口是真的）。
# 端口每次启动随机，从监听里找 DSH 那个进程。找不到才退回静态桩（dist + 假接口，只证明页面能开）。
real_port=$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk '$1=="DeepSeek"{split($9,a,":");print a[2];exit}')
real_ok=""
if [ -n "$real_port" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 3 "http://127.0.0.1:$real_port/workbench/" || echo 000)
  [ "$code" = "200" ] && real_ok="http://127.0.0.1:$real_port/workbench/"
fi
if [ -n "$real_ok" ]; then
  echo "   ok（真面板 $real_ok，接口是真的）"
else
  echo "   （没找到在跑的 DSH 真面板，退回静态桩：接口是假的，只证明页面能开）"
  url=http://127.0.0.1:8982/workbench/
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 2 "$url" || echo 000)
  started=""
  if [ "$code" != "200" ]; then
    node scripts/preview.mjs >/tmp/wb-preview.log 2>&1 &
    started=$!
    sleep 1.5
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "$url" || echo 000)
  fi
  [ "$code" = "200" ] && echo "   ok（静态桩 $url）" || { echo "   ✗ 页面打不开（$code），看 /tmp/wb-preview.log"; fail=1; }
  [ -n "$started" ] && { kill "$started" 2>/dev/null; wait "$started" 2>/dev/null; echo "   （8982 是临时起的，已关）"; }
fi

echo "④ 有没有写死容器高度"
hard=$(grep -rnE 'height:\s*[0-9]{3,}px' src/styles.css 2>/dev/null | grep -vE 'min-height|max-height' || true)
[ -n "$hard" ] && { echo "   ⚠ 有写死的固定高度："; echo "$hard"; fail=1; } || echo "   ok"

echo
[ "$fail" = "0" ] && echo "全部通过 → 可以报了" || echo "没过 → 先说没过，别报好了"
exit $fail
