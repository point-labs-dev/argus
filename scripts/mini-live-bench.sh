#!/bin/bash
# Read-only. Copies 30 s of each main from Argus's local go2rtc restream, then
# decodes the copies with the ffmpeg Argus runs: one at a time, then the
# VideoToolbox cases at once. Changes no camera, NVR, go2rtc, launchd or Argus
# setting. Linux has no VideoToolbox. Those lines fail open and the libx264
# lines still print.
P=/Library/LaunchDaemons/dev.point-labs.argus.plist
env_of() { /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$P" 2>/dev/null; }
FF="$(env_of ARGUS_FFMPEG)"; FF="${FF:-ffmpeg}"
DYLD="$(env_of DYLD_FALLBACK_LIBRARY_PATH)"; [ -n "$DYLD" ] && export DYLD_FALLBACK_LIBRARY_PATH="$DYLD"
CAMS="${BENCH_CAMS:-front-l front-r backyard-left}"
DIR="$(mktemp -d /tmp/argus-bench.XXXXXX)"
VT='-flags low_delay -hwaccel videotoolbox'
# The live MAIN picture chain after decode: production scale to 1280x720.
SCALE='-vf scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2 -r 30'
# libx264 as #60 encodes a sub and a smaller main. The concurrent full chain of
# three of these failed the 1.20x bar on the Mini (2026-12-02).
LIBX264='-c:v libx264 -preset faster -tune zerolatency -profile:v baseline -level 3.1 -pix_fmt yuv420p -b:v 2000k -maxrate 2000k -bufsize 4000k -bf 0 -g 120'
# h264_videotoolbox for the three big mains. realtime stays off. The 2026-06-12
# encoder pulsed with realtime enabled. Baseline, no B-frames.
VTENC='-c:v h264_videotoolbox -profile:v baseline -level 3.1 -pix_fmt yuv420p -b:v 2000k -maxrate 2000k -bufsize 4000k -constant_bit_rate 1 -realtime 0 -allow_sw 0 -g 120'
# Software encode fallback. ultrafast, still Baseline, still no B-frames.
SWENC='-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -level 3.1 -pix_fmt yuv420p -b:v 2000k -maxrate 2000k -bufsize 4000k -bf 0 -g 120'
echo "host: $(sysctl -n machdep.cpu.brand_string 2>/dev/null) logical_cpus=$(sysctl -n hw.logicalcpu 2>/dev/null)"
echo "ffmpeg: $(command -v "$FF") | $(file -b "$(command -v "$FF")" | cut -c1-60) | $("$FF" -hide_banner -version | head -1)"
echo "hwaccels: $("$FF" -hide_banner -hwaccels | tail -n +2 | tr '\n' ' ')"

# bench CAM NAME "DECODE FLAGS" "ENCODE TAIL"
bench() {
  local extra=()
  [ -n "$4" ] && read -r -a extra <<<"$SCALE $4"
  "$FF" -hide_banner -nostats -progress pipe:1 -benchmark $3 -i "$DIR/$1.mkv" -map 0:v:0 "${extra[@]}" -f null - >"$DIR/$1.$2.log" 2>&1
}
# realtime = seconds of camera stream processed per second of wall time; 1.00x keeps up.
report() {
  local log="$DIR/$1.$2.log" frame out_us utime stime rtime vt_failed
  frame=$(grep '^frame=' "$log" | tail -1 | cut -d= -f2)
  out_us=$(grep '^out_time_us=' "$log" | tail -1 | cut -d= -f2)
  read -r utime stime rtime <<<"$(sed -n 's/.*utime=\([0-9.]*\)s stime=\([0-9.]*\)s rtime=\([0-9.]*\)s.*/\1 \2 \3/p' "$log" | tail -1)"
  vt_failed=$(grep -c 'Failed setup for format videotoolbox' "$log")
  awk -v c="$1" -v n="$2" -v f="${frame:-0}" -v o="${out_us:-0}" -v u="${utime:-0}" -v s="${stime:-0}" -v r="${rtime:-0}" -v x="$vt_failed" \
    'BEGIN { o = (o ~ /^[0-9]+$/) ? o / 1e6 : 0
             printf "%-13s %-36s frames=%d fps=%.1f realtime=%.2fx cpu_cores=%.2f vt_init_failed=%d\n", c, n, f, (r > 0 ? f / r : 0), (r > 0 ? o / r : 0), (r > 0 ? (u + s) / r : 0), x }'
  [ "${frame:-0}" = 0 ] && grep -m1 -iE 'error|unrecognized|failed' "$log" | sed "s/^/$1 $2: /"
}

captured=()
for cam in $CAMS; do
  if "$FF" -hide_banner -loglevel error -rtsp_transport tcp -i "rtsp://127.0.0.1:8554/$cam" -map 0:v:0 -c copy -t 30 -y "$DIR/$cam.mkv"; then
    captured+=("$cam")
  else
    echo "$cam: capture failed"
  fi
done

for cam in "${captured[@]}"; do
  echo "$cam: $("$FF" -hide_banner -i "$DIR/$cam.mkv" 2>&1 | grep -m1 -o 'Video: .*')"
  pictures=$("$FF" -hide_banner -loglevel error -progress "$DIR/$cam.source.log" -i "$DIR/$cam.mkv" -map 0:v:0 -c copy -f framecrc - | grep -vc '^#')
  awk -F= -v c="$cam" -v f="$pictures" '$1 == "out_time_us" && $2 ~ /^[0-9]+$/ { o = $2 / 1e6 }
    END { printf "%-13s source pictures=%d over %.1f s = %.2f pictures/s\n", c, f, o, (o > 0 ? f / o : 0) }' "$DIR/$cam.source.log"
  bench "$cam" a8aa21a_software "-flags low_delay" ""; report "$cam" a8aa21a_software
  bench "$cam" pr60_software "" ""; report "$cam" pr60_software
  bench "$cam" pr60_videotoolbox "$VT" ""; report "$cam" pr60_videotoolbox
  bench "$cam" pr60_software_full_chain "" "$LIBX264"; report "$cam" pr60_software_full_chain
  bench "$cam" pr60_videotoolbox_full_chain "$VT" "$LIBX264"; report "$cam" pr60_videotoolbox_full_chain
  bench "$cam" pr60_vt_encode_full_chain "$VT" "$VTENC"; report "$cam" pr60_vt_encode_full_chain
  bench "$cam" pr60_sw_encode_fallback_full_chain "" "$SWENC"; report "$cam" pr60_sw_encode_fallback_full_chain
done

if [ "${#captured[@]}" -gt 1 ]; then
  for cam in "${captured[@]}"; do bench "$cam" concurrent_videotoolbox "$VT" "" & done; wait
  for cam in "${captured[@]}"; do report "$cam" concurrent_videotoolbox; done
  for cam in "${captured[@]}"; do bench "$cam" concurrent_videotoolbox_full_chain "$VT" "$LIBX264" & done; wait
  for cam in "${captured[@]}"; do report "$cam" concurrent_videotoolbox_full_chain; done
  for cam in "${captured[@]}"; do bench "$cam" concurrent_vt_encode_full_chain "$VT" "$VTENC" & done; wait
  for cam in "${captured[@]}"; do report "$cam" concurrent_vt_encode_full_chain; done
fi
rm -rf "$DIR"
