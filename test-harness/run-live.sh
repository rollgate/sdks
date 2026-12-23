#!/usr/bin/env bash
# Contract tests of the server SDKs in this checkout against a real API.
#   CONTRACT_API_URL=http://localhost:4000 test-harness/run-live.sh [sdk-go sdk-node ...]
# The API must be a throwaway one: each run registers a user and creates a project,
# and its free plan needs more than one SSE connection.
# Needs go, node, python3, java + maven and dotnet, for the SDKs that are run.
set -euo pipefail
: "${CONTRACT_API_URL:?set CONTRACT_API_URL}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(mktemp -d)"
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null || true; rm -rf "$OUT"' EXIT
SDKS=("$@")
[ ${#SDKS[@]} -gt 0 ] || SDKS=(sdk-node sdk-go sdk-python sdk-java sdk-dotnet)

# Builds the test service from the SDK sources of this checkout and leaves its
# command in $OUT/<sdk>.sh.
build() {
  cd "$ROOT/packages/$1"
  case "$1" in
    sdk-node)
      (cd "$ROOT" && npm ci --silent && npm run build --workspace=packages/sdk-core && npm run build --workspace=packages/sdk-node)
      (cd test-service && npx tsc)
      echo "exec node '$PWD/test-service/dist/index.js'" ;;
    sdk-go)
      (cd testservice && go build -o "$OUT/sdk-go" .)
      echo "exec '$OUT/sdk-go'" ;;
    sdk-python)
      python3 -m venv "$OUT/venv"
      "$OUT/venv/bin/pip" install -q . -r test_service/requirements.txt
      echo "exec '$OUT/venv/bin/python' '$PWD/test_service/main.py'" ;;
    sdk-java)
      version="$(mvn -q help:evaluate -Dexpression=project.version -DforceStdout)"
      mvn -q -DskipTests -Dgpg.skip install
      (cd test-service && mvn -q -DskipTests "-Drollgate.sdk.version=$version" clean package)
      echo "exec java -jar '$PWD/test-service/target/rollgate-sdk-test-service-0.1.0.jar'" ;;
    sdk-dotnet)
      dotnet build test-service -c Release -v q -o "$OUT/dotnet"
      echo "exec dotnet '$OUT/dotnet/TestService.dll'" ;;
    *) echo "unknown SDK: $1" >&2; return 1 ;;
  esac > "$OUT/$1.log"
  tail -n 1 "$OUT/$1.log" > "$OUT/$1.sh"
}

builds=()
for sdk in "${SDKS[@]}"; do build "$sdk" & builds+=("$!"); done
broken=0
for i in "${!builds[@]}"; do
  wait "${builds[$i]}" || { echo "build of ${SDKS[$i]} failed"; cat "$OUT/${SDKS[$i]}.log" 2>/dev/null; broken=1; }
done
[ "$broken" -eq 0 ] || exit 1

(cd "$ROOT/test-harness" && go test -tags live -c -o "$OUT/contract" ./internal/live)

listening() { (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }

port=${CONTRACT_FIRST_PORT:-8101}
declare -A TESTS
for sdk in "${SDKS[@]}"; do
  # A service left there by someone else would answer in place of the one built here.
  while listening "$port"; do port=$((port + 1)); done
  PORT=$port bash "$OUT/$sdk.sh" > "$OUT/$sdk.service.log" 2>&1 &
  service=$!
  PIDS+=("$service")
  url="http://127.0.0.1:$port"
  for _ in $(seq 60); do
    curl -sf "$url" > /dev/null && break
    kill -0 "$service" 2> /dev/null || break
    sleep 0.5
  done
  port=$((port + 1))
  CONTRACT_SERVICE="$sdk=$url" "$OUT/contract" -test.v -test.timeout 8m > "$OUT/$sdk.txt" 2>&1 &
  TESTS[$sdk]=$!
  PIDS+=("$!")
done

failed=0
for sdk in "${SDKS[@]}"; do
  code=0; wait "${TESTS[$sdk]}" || code=$?
  count() { grep -c -- "--- $1" "$OUT/$sdk.txt" || true; }
  result=OK
  if [ "$code" -ne 0 ] || [ "$(count PASS)" -eq 0 ]; then result=FAILED; failed=1; fi
  printf '%-7s %-11s %s passed, %s failed, %s known defects\n' "$result" "$sdk" "$(count PASS)" "$(count FAIL)" "$(count SKIP)"
  if [ "$result" = FAILED ]; then
    cat "$OUT/$sdk.txt"
    echo "--- last lines of the test service"; tail -n 20 "$OUT/$sdk.service.log"
  else
    grep -h "known defect:" "$OUT/$sdk.txt" | sed 's/.*known defect:/        known:/' | sort | uniq -c || true
  fi
done
exit $failed
