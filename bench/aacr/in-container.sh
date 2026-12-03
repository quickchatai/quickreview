#!/usr/bin/env bash
# Entrypoint of the qcr-bench image. bench.sh (on the host) decides the mounts
# and the network; this script only dispatches, inside them.
#
#   prefetch <set> [cli flags…]   → node cli prefetch
#   review   <set> [cli flags…]   → node cli review --out /bench-out
#   eval     <set> <judge> <rounds> [--only ids]
#   report   <set> [--only ids]
#   results  <set> [--only ids]   rebuild the scored files from the case dirs
#   agents   [--profile NAME]
#   whatif   <set> [--only ids]   what-if variants from /bench-out/source (a copied run)
#   whatif-eval <set> <judge> <rounds> [--only ids]   score the what-if variants
#   whatif-report <set> [--only ids]
#   shell                          an interactive shell in the same sandbox
#
# The open-code-review baseline arm (image target `ocr`):
#   ocr-review <set> [cli flags…] → the loopback Codex bridge + node cli ocr-review
#   eval / report with BENCH_ARM=ocr score and report that arm: only the `all`
#   variant (OCR comments carry no severity tag), the OCR report.
#
# The Codex CLI arm (image target `codex`):
#   codex-review <set> [cli flags…] → node cli codex-review (the harness's reviewers/codex.py
#   via codex_arm.py, one case at a time); eval / report with BENCH_ARM=codex likewise.
# The OpenCode arm (image target `opencode`):
#   opencode-review <set> [cli flags…] → the same loopback Codex bridge + node cli opencode-review
#   eval / report with BENCH_ARM=opencode: only the `all` variant, the OpenCode report.
# The Claude Code arm (image target `claude`; the project's one sanctioned
# place to run Claude Code — `claude` runs HERE, inside this sandbox, and nowhere else):
#   claude-review <set> [cli flags…] → node cli claude-review → claude_driver.py →
#   the harness's own reviewers/claude.py, which runs `claude -p '/code-review …'`.
#   claude-rebuild <set> [--only ids] → node cli claude-rebuild: rebuild each result
#   file's OCR-shaped `review` view from what the harness stored (the prose parser
#   for raw text; no model, --network none), then claude_driver.py --check-results.
#   eval / report with BENCH_ARM=claude score that view with the harness's OCR
#   reader (`--reviewer ocr`, as for every other arm), `all` variant only — and
#   refuse a run whose result files carry no view yet.
# The pi-review arm (image target `pireview`):
#   pireview-review <set> [cli flags…] → node cli pireview-review (@zephyrdeng/pi-review on
#   this image's pi, one case at a time, the refresh-disabled login copy); eval / report with
#   BENCH_ARM=pireview: only the `all` variant, the pi-review report.
# The PR-Agent arm (image target `pragent`):
#   pragent-review <set> [cli flags…] → the loopback Codex bridge (gpt-6.1-sol) + node cli
#   pragent-review (PR-Agent's own CLI, /describe, /review, /improve on its local git provider,
#   via pragent_driver.py, one case at a time); eval / report with BENCH_ARM=pragent:
#   only the `all` variant, the PR-Agent report.
set -euo pipefail

ROOT=/opt/quickreview/sandbox
CLI=(node "$ROOT/dist/src/bench/cli.js")
SETS=/opt/quickreview/bench/sets
# Private replay sets (recorded rounds of a private repo) are never
# baked into the image: bench.sh mounts QCR_BENCH_PRIVATE_SETS here, read-only,
# when it is set. A name in the image's sets wins.
PRIVATE_SETS=/opt/quickreview/bench/private-sets
mkdir -p "$HOME"
# Seed the project .pi/ (a tmpfs under the read-only root) from the baked copy.
if [[ -w "$ROOT/.pi" && ! -e "$ROOT/.pi/settings.json" ]]; then
  cp -r /opt/quickreview/bench/pi-project/. "$ROOT/.pi/"
  mkdir -p "$ROOT/.pi/agents"
fi

set_file() {
  local f="$SETS/$1.json"
  [[ -f "$f" ]] || f="$PRIVATE_SETS/$1.json"
  [[ -f "$f" ]] || { echo "unknown set '$1' (have: $({ ls "$SETS"; ls "$PRIVATE_SETS" 2>/dev/null; } | grep '\.json$' | sed 's/\.json$//' | tr '\n' ' '))" >&2; exit 2; }
  echo "$f"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  prefetch)
    set_name="$1"; shift
    exec "${CLI[@]}" prefetch --set "$(set_file "$set_name")" --store /repos "$@" ;;
  review)
    set_name="$1"; shift
    exec "${CLI[@]}" review --set "$(set_file "$set_name")" --store /repos --out /bench-out "$@" ;;
  report)
    set_name="$1"; shift
    report_cmd=report; [[ "${BENCH_ARM:-qcr}" != qcr ]] && report_cmd="${BENCH_ARM}-report"
    exec "${CLI[@]}" "$report_cmd" --set "$(set_file "$set_name")" --out /bench-out "$@" ;;
  ocr-review)
    set_name="$1"; shift
    command -v opencodereview >/dev/null || { echo "this image has no open-code-review — build it with: bench.sh build --arm ocr" >&2; exit 2; }
    # The bridge reads the SAME refresh-disabled token copy the review and the
    # judge use (src/bench/auth.ts); `ocr-review` re-takes it before every case.
    "${CLI[@]}" auth --need-min 40 || { echo "ocr: no usable pi login (see above)" >&2; exit 1; }
    python3 /opt/quickreview/bench/codex_bridge.py --port 8766 \
      --model "${OCR_BRIDGE_MODEL:-gpt-6-sol}" --effort "${OCR_BRIDGE_EFFORT:-medium}" \
      --log /bench-out/bridge.jsonl >> /bench-out/bridge.log 2>&1 &
    bridge_pid=$!
    trap 'kill "$bridge_pid" 2>/dev/null || true' EXIT
    up=0
    for _ in $(seq 1 50); do
      curl -fsS http://127.0.0.1:8766/health >/dev/null 2>&1 && { up=1; break; }
      sleep 0.2
    done
    [[ "$up" == 1 ]] || { echo "codex bridge never answered /health — see bridge.log" >&2; exit 1; }
    status=0
    "${CLI[@]}" ocr-review --set "$(set_file "$set_name")" --store /repos --out /bench-out \
      --bridge http://127.0.0.1:8766 "$@" || status=$?
    exit "$status" ;;
  codex-review)
    set_name="$1"; shift
    command -v codex >/dev/null || { echo "this image has no Codex CLI — build it with: bench.sh build --arm codex" >&2; exit 2; }
    exec "${CLI[@]}" codex-review --set "$(set_file "$set_name")" --store /repos --out /bench-out "$@" ;;
  # ---- the OpenCode arm ------------------------------------------------------
  opencode-review)
    set_name="$1"; shift
    command -v opencode >/dev/null || { echo "this image has no OpenCode — build it with: bench.sh build --arm opencode" >&2; exit 2; }
    if [[ "${QCR_OPENCODE_PROVIDER:-bridge}" == native ]]; then
      # OpenCode's OWN ChatGPT provider (src/bench/opencode.ts header): no
      # bridge; each case gets an auth.json built from the refresh-disabled copy.
      "${CLI[@]}" auth --need-min 40 || { echo "opencode: no usable pi login (see above)" >&2; exit 1; }
      exec "${CLI[@]}" opencode-review --set "$(set_file "$set_name")" --store /repos --out /bench-out \
        --provider native --variant "${OPENCODE_BRIDGE_EFFORT:-medium}" "$@"
    fi
    # The bridge reads the SAME refresh-disabled token copy the review and the
    # judge use (src/bench/auth.ts); `opencode-review` re-takes it before every case.
    "${CLI[@]}" auth --need-min 40 || { echo "opencode: no usable pi login (see above)" >&2; exit 1; }
    python3 /opt/quickreview/bench/codex_bridge.py --port 8766 \
      --model "${OPENCODE_BRIDGE_MODEL:-gpt-6-sol}" --effort "${OPENCODE_BRIDGE_EFFORT:-medium}" \
      --log /bench-out/bridge.jsonl >> /bench-out/bridge.log 2>&1 &
    bridge_pid=$!
    trap 'kill "$bridge_pid" 2>/dev/null || true' EXIT
    up=0
    for _ in $(seq 1 50); do
      curl -fsS http://127.0.0.1:8766/health >/dev/null 2>&1 && { up=1; break; }
      sleep 0.2
    done
    [[ "$up" == 1 ]] || { echo "codex bridge never answered /health — see bridge.log" >&2; exit 1; }
    status=0
    "${CLI[@]}" opencode-review --set "$(set_file "$set_name")" --store /repos --out /bench-out \
      --bridge http://127.0.0.1:8766 --variant "${OPENCODE_BRIDGE_EFFORT:-medium}" "$@" || status=$?
    exit "$status" ;;
  claude-review)
    # --- the Claude Code arm (the ONLY path that runs `claude`) ---
    set_name="$1"; shift
    command -v claude >/dev/null || { echo "this image has no Claude Code — build it with: bench.sh build --arm claude" >&2; exit 2; }
    [[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}" ]] \
      || { echo "claude: no credential — bench.sh passes bench/aacr/claude.env with --env-file" >&2; exit 1; }
    exec "${CLI[@]}" claude-review --set "$(set_file "$set_name")" --store /repos --out /bench-out "$@" ;;
  claude-rebuild)
    # The Claude Code arm's view, rebuilt from the stored results: no model, no
    # network, the harness's payload untouched. Paths are checked against the
    # PR's changed files from the (read-only) prefetched store.
    set_name="$1"; shift
    "${CLI[@]}" claude-rebuild --set "$(set_file "$set_name")" --store /repos --out /bench-out "$@"
    # The harness's own readers: structured findings → its Claude reader and the
    # OCR reader must see the same comments; prose → the OCR reader sees them all.
    exec /opt/aacr-venv/bin/python /opt/quickreview/bench/claude_driver.py --check-results /bench-out/results/all ;;
  pireview-review)
    set_name="$1"; shift
    command -v pi-review >/dev/null || { echo "this image has no pi-review — build it with: bench.sh build --arm pireview" >&2; exit 2; }
    exec "${CLI[@]}" pireview-review --set "$(set_file "$set_name")" --store /repos --out /bench-out "$@" ;;
  pragent-review)
    set_name="$1"; shift
    [[ -x /opt/pragent-venv/bin/python ]] || { echo "this image has no PR-Agent — build it with: bench.sh build --arm pragent" >&2; exit 2; }
    # The bridge reads the SAME refresh-disabled token copy the review and the
    # judge use (src/bench/auth.ts); `pragent-review` re-takes it before every case.
    "${CLI[@]}" auth --need-min 40 || { echo "pragent: no usable pi login (see above)" >&2; exit 1; }
    python3 /opt/quickreview/bench/codex_bridge.py --port 8766 \
      --model "${PRAGENT_BRIDGE_MODEL:-gpt-6.1-sol}" --effort "${PRAGENT_BRIDGE_EFFORT:-medium}" \
      --log /bench-out/bridge.jsonl >> /bench-out/bridge.log 2>&1 &
    bridge_pid=$!
    trap 'kill "$bridge_pid" 2>/dev/null || true' EXIT
    up=0
    for _ in $(seq 1 50); do
      curl -fsS http://127.0.0.1:8766/health >/dev/null 2>&1 && { up=1; break; }
      sleep 0.2
    done
    [[ "$up" == 1 ]] || { echo "codex bridge never answered /health — see bridge.log" >&2; exit 1; }
    status=0
    "${CLI[@]}" pragent-review --set "$(set_file "$set_name")" --store /repos --out /bench-out \
      --bridge http://127.0.0.1:8766 "$@" || status=$?
    exit "$status" ;;
  results)
    set_name="$1"; shift
    exec "${CLI[@]}" results --set "$(set_file "$set_name")" --out /bench-out "$@" ;;
  agents)
    exec "${CLI[@]}" agents "$@" ;;
  eval|whatif-eval)
    set_name="$1"; judge="$2"; rounds="$3"; shift 3
    set_path="$(set_file "$set_name")"
    # Which arm this run dir holds (run.json `reviewer`; QuickReview runs carry
    # none) must be the arm bench.sh was asked to score.
    arm="${BENCH_ARM:-qcr}"
    run_arm="$(python3 -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("reviewer") or "qcr")
except Exception: print("qcr")' /bench-out/run.json)"
    [[ "$run_arm" == "$arm" ]] || { echo "this run dir holds the $run_arm arm — score it with bench.sh eval --arm $run_arm" >&2; exit 2; }
    if [[ "$cmd" == eval ]]; then
      variants="all no-nits blockers"; report_cmd=report
      [[ "$arm" != qcr ]] && { variants="all"; report_cmd="$arm-report"; }
    else
      variants="posted posted+killed posted+merged all-candidates"; report_cmd=whatif-report
    fi
    # QCR_EVAL_VARIANTS (bench.sh eval --variants) narrows the `eval` variants
    # — compare.py reads only `all`; the other two feed report.md.
    if [[ "$cmd" == eval && -n "${QCR_EVAL_VARIANTS:-}" ]]; then
      for v in ${QCR_EVAL_VARIANTS//,/ }; do
        [[ " $variants " == *" $v "* ]] || { echo "variant $v is not one of: $variants" >&2; exit 2; }
      done
      variants="${QCR_EVAL_VARIANTS//,/ }"
    fi
    # Every arm is scored by the harness's OCR reader on `review.comments` — the
    # Claude Code arm too, on the view claude-rebuild (or its review) wrote.
    reader=ocr
    if [[ "$arm" == claude && "$cmd" == eval ]]; then
      /opt/aacr-venv/bin/python /opt/quickreview/bench/claude_driver.py --check-results /bench-out/results/all --require-view \
        || { echo "this Claude Code run's result files have no review view — run: bench.sh claude-rebuild --arm claude --run <id> --set $set_name" >&2; exit 2; }
    fi
    line_k="${QCR_LINE_K:-1}"
    shards="${QCR_EVAL_SHARDS:-1}"
    [[ "$shards" =~ ^[1-9][0-9]?$ ]] || { echo "QCR_EVAL_SHARDS must be 1..99" >&2; exit 2; }
    SHARDS_PY=/opt/quickreview/bench/eval_shards.py
    nvar=1; [[ "$line_k" == 1 ]] && nvar="$(wc -w <<< "$variants")"
    mkdir -p /bench-out/eval
    subset="/bench-out/eval/aacr_bench_v1_${set_name}.jsonl"
    "${CLI[@]}" subset --set "$set_path" --dataset /opt/aacr-data/aacr_bench_v1.jsonl --out "$subset" "$@"
    expected="$(grep -c . "$subset")"
    shim_pid=""
    case "$judge" in
      mock)
        export JUDGE_USE_MOCK=true
        echo "MOCK — the harness's local string similarity. Plumbing check only; these numbers mean nothing." > /bench-out/judge.txt ;;
      openai)
        : "${JUDGE_BASE_URL:?openai judge needs JUDGE_BASE_URL (bench/aacr/judge.env)}"
        : "${JUDGE_API_KEY:?openai judge needs JUDGE_API_KEY (bench/aacr/judge.env)}"
        : "${JUDGE_MODEL:?openai judge needs JUDGE_MODEL (bench/aacr/judge.env)}"
        export JUDGE_USE_MOCK=false
        echo "\`${JUDGE_MODEL}\` via an OpenAI-compatible endpoint, temperature 0.7 (the harness default), ${rounds} round(s) averaged" > /bench-out/judge.txt ;;
      codex)
        model="${JUDGE_CODEX_MODEL:-openai-codex/gpt-6-sol:low}"
        # The same read-only, refresh-disabled token copy the review uses.
        "${CLI[@]}" auth --need-min 180 || { echo "judge: no usable pi login (see above)" >&2; exit 1; }
        # One call in flight per harness process: each judges sequentially.
        python3 /opt/quickreview/bench/judge_shim.py --port 8765 --model "$model" --concurrency "$((shards * nvar))" > /bench-out/eval/judge-shim.log 2>&1 &
        shim_pid=$!
        up=0
        for _ in $(seq 1 50); do
          curl -fsS http://127.0.0.1:8765/health >/dev/null 2>&1 && { up=1; break; }
          sleep 0.2
        done
        [[ "$up" == 1 ]] || { echo "judge shim never answered /health — see eval/judge-shim.log" >&2; kill "$shim_pid" 2>/dev/null || true; exit 1; }
        export JUDGE_USE_MOCK=false JUDGE_BASE_URL=http://127.0.0.1:8765/v1 JUDGE_API_KEY=local JUDGE_MODEL="$model"
        echo "\`${model}\` through the local pi shim (NOT the paper's Qwen3-235B judge — same prompt, different model), ${rounds} round(s) averaged" > /bench-out/judge.txt ;;
      *) echo "judge must be mock | openai | codex" >&2; exit 2 ;;
    esac
    status=0
    # --line-k N (N != 1) is a DIAGNOSTIC: it separates "found the issue" from
    # "put it within one line of the reference". It scores a copy of the `all`
    # results in results/all-k<N>/ and never touches the official ±1 numbers.
    [[ "$line_k" != 1 ]] && variants="all-k$line_k"
    # Every variant is its own harness run in its own results dir, so they run
    # side by side; with QCR_EVAL_SHARDS > 1 each is also split by instance
    # (eval_shards.py). One variant's outcome lands in /tmp/eval-status/<v>.
    rm -rf /tmp/eval-status /tmp/eval-shards; mkdir -p /tmp/eval-status
    eval_variant() {
      local variant="$1" dir="/bench-out/results/$1" log="/bench-out/eval/harness-$1.log" st=0 n k
      if [[ "$line_k" != 1 ]]; then
        [[ -d /bench-out/results/all ]] || { echo "no results for variant all — run review first" >&2; echo 1 > "/tmp/eval-status/$variant"; return; }
        rm -rf "$dir"; mkdir -p "$dir"
        find /bench-out/results/all -maxdepth 1 -name '*.json' ! -name "metrics_*" -exec cp {} "$dir"/ \;
      fi
      [[ -d "$dir" ]] || { echo "no results for variant $variant — run review (or whatif) first" >&2; echo 1 > "/tmp/eval-status/$variant"; return; }
      # every reader's old metrics go (a Claude Code run scored before the OCR
      # view existed left metrics_claude_*, which compare.py would also read)
      rm -f "$dir"/metrics_*.json
      # The judge of this variant's metrics, kept beside them with its
      # warnings: a later eval of other variants (--variants) rewrites
      # judge.txt, never this (report.ts variantJudge).
      head -n 1 /bench-out/judge.txt > "$dir/judge.txt"
      echo "== eval: $variant ($expected instances, judge $judge, $rounds round(s), $shards shard(s))" >&2
      if [[ "$shards" == 1 ]]; then
        ( cd /opt/aacr-bench/evaluation && /opt/aacr-venv/bin/python -m pipeline run --stage eval --reviewer "$reader" \
            --dataset "$subset" --results-dir "$dir" --eval-rounds "$rounds" --line-k "$line_k" ) \
          > "$log" 2>&1 || st=1
      else
        local work="/tmp/eval-shards/$variant" pids=() dirs=()
        n="$(python3 "$SHARDS_PY" split --dataset "$subset" --results "$dir" --shards "$shards" --into "$work")" || n=0
        for ((k = 0; k < n; k++)); do
          ( cd /opt/aacr-bench/evaluation && /opt/aacr-venv/bin/python -m pipeline run --stage eval --reviewer "$reader" \
              --dataset "$work/$k/dataset.jsonl" --results-dir "$work/$k" --eval-rounds "$rounds" --line-k "$line_k" ) \
            > "$work/$k.log" 2>&1 &
          pids+=($!); dirs+=("$work/$k")
        done
        [[ "$n" -gt 0 ]] || st=1
        for p in ${pids[@]+"${pids[@]}"}; do wait "$p" || st=1; done
        : > "$log"
        for ((k = 0; k < n; k++)); do { echo "=== shard $k/$n"; cat "$work/$k.log"; } >> "$log"; done
        if [[ "$st" == 0 ]]; then
          /opt/aacr-venv/bin/python "$SHARDS_PY" merge --dataset "$subset" --out "$dir" --rounds "$rounds" \
            --line-k "$line_k" --reviewer "$reader" "${dirs[@]}" >> "$log" 2>&1 || st=1
        fi
      fi
      [[ "$st" == 0 ]] || { echo "harness failed for $variant — see eval/harness-$variant.log" >&2; echo 1 > "/tmp/eval-status/$variant"; return; }
      # A judge call that errors is scored by the harness as a NON-match
      # (judge.py) and the run still exits 0 — deflated numbers that look
      # real. Count them and refuse to call the result clean.
      errs="$(grep -c '裁判模型调用失败' "$log" || true)"
      if [[ "${errs:-0}" != "0" ]]; then
        echo "JUDGE ERRORS for $variant: $errs call(s) failed and were scored as non-matches" >&2
        echo "- WARNING ($variant): $errs judge call(s) FAILED and were scored as non-matches — the semantic numbers are deflated (eval/harness-$variant.log)" \
          | tee -a "$dir/judge.txt" >> /bench-out/judge.txt
        st=1
      fi
      # The scorer silently skips an instance with no result file; refuse a
      # number built on fewer instances than the set has — in EVERY round
      # (the averaged file carries floats, so the per-round files are read).
      got="$(python3 - "$dir" "$rounds" "$reader" <<'PY'
import glob, json, sys
files = [f for f in sorted(glob.glob(sys.argv[1] + f"/metrics_{sys.argv[3]}_*.json")) if "average" not in f]
if len(files) != int(sys.argv[2]):
    print(f"{len(files)}-of-{sys.argv[2]}-rounds")
else:
    print(min(int(json.load(open(f))["summary"]["evaluated_instances"]) for f in files))
PY
)"
      if [[ "$got" != "$expected" ]]; then
        echo "EVAL INCOMPLETE for $variant: scored $got of $expected instances" >&2
        echo "- WARNING ($variant): EVAL INCOMPLETE — scored $got of $expected instances" \
          | tee -a "$dir/judge.txt" >> /bench-out/judge.txt
        st=1
      fi
      echo "$st" > "/tmp/eval-status/$variant"
    }
    vpids=()
    for variant in $variants; do eval_variant "$variant" & vpids+=($!); done
    for p in "${vpids[@]}"; do wait "$p" || true; done
    for variant in $variants; do
      [[ "$(cat "/tmp/eval-status/$variant" 2>/dev/null || echo 1)" == 0 ]] || status=1
    done
    [[ -n "$shim_pid" ]] && kill "$shim_pid" 2>/dev/null || true
    [[ "$line_k" == 1 ]] && "${CLI[@]}" "$report_cmd" --set "$set_path" --out /bench-out "$@"
    exit "$status" ;;
  judge)
    set_name="$1"; rounds="$2"; shift 2
    exec "${CLI[@]}" defect-judge --set "$(set_file "$set_name")" \
      --defects "/opt/quickreview/bench/defects/$set_name.json" --store /repos --out /bench-out --rounds "$rounds" "$@" ;;
  judge-report)
    set_name="$1"; shift 2
    exec "${CLI[@]}" defect-report --set "$(set_file "$set_name")" \
      --defects "/opt/quickreview/bench/defects/$set_name.json" --out /bench-out "$@" ;;
  whatif)
    set_name="$1"; shift
    exec "${CLI[@]}" whatif --set "$(set_file "$set_name")" --out /bench-out "$@" ;;
  whatif-report)
    set_name="$1"; shift
    exec "${CLI[@]}" whatif-report --set "$(set_file "$set_name")" --out /bench-out "$@" ;;
  shell)
    exec bash ;;
  *)
    sed -n '2,19p' "$0"; exit 2 ;;
esac
