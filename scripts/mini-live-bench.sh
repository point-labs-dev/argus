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
# Live VideoToolbox decode. ffmpeg-homebridge 8.0 rejects output format videotoolbox.
VTDEC='-flags low_delay -hwaccel videotoolbox -hwaccel_output_format videotoolbox_vld'
# Older comparison lines. Not the big-main live filter.
SCALE='-vf scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2 -r 30'
# libx264 as #60 encodes a sub and a smaller main. The concurrent full chain of
# three of these failed the 1.20x bar on the Mini (2026-12-02).
LIBX264='-c:v libx264 -preset faster -tune zerolatency -profile:v baseline -level 3.1 -pix_fmt yuv420p -b:v 2000k -maxrate 2000k -bufsize 4000k -bf 0 -g 120'
# Live big-main encoder for a 1280x720 session at 30 fps and asked 2000k.
# Level is the HomeKit default, 4.0. r6c measured 3.1.
# libx264EncodeArgs puts -vf between -r and -bf. This tail is that argv with -vf removed.
# VTDEC, including -flags low_delay, is passed before -i.
LIVE_ENC='-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -level 4.0 -pix_fmt yuv420p -color_range tv -r 30 -bf 0 -g 120 -keyint_min 60 -force_key_frames expr:eq(t,0)+gte(t,n_forced*2) -b:v 1600k -bufsize 400k -maxrate 1600k -bsf:v dump_extra=freq=keyframe'
# Same integer fit as fitEvenInside. scale_vt has no aspect option.
fit_even() {
  local sw=$1 sh=$2 bw=1280 bh=720 fw fh raw
  if [ $((sw * bh)) -ge $((sh * bw)) ]; then
    fw=$((bw - bw % 2))
    raw=$((sh * fw / sw))
    fh=$((raw - raw % 2))
  else
    fh=$((bh - bh % 2))
    raw=$((sw * fh / sh))
    fw=$((raw - raw % 2))
  fi
  echo "$fw $fh"
}
# Software-decode fallback vf. Same gate and CPU scale as buildLiveVideoFilter for a 1280x720 main.
CPU_VF='select=if(eq(key\,1)\,st(1\,1)\,ld(1)),setpts=PTS-STARTPTS,scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2'
# Live vf for a big main: the main keyframe gate, then scale_vt. sw sh come from the captured file.
live_vf() {
  local fw fh
  read -r fw fh <<<"$(fit_even "$1" "$2")"
  printf '%s,scale_vt=w=%s:h=%s,hwdownload,format=nv12,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p' \
    'select=if(eq(key\,1)\,st(1\,1)\,ld(1)),setpts=PTS-STARTPTS' "$fw" "$fh"
}
echo "host: $(sysctl -n machdep.cpu.brand_string 2>/dev/null) logical_cpus=$(sysctl -n hw.logicalcpu 2>/dev/null)"
echo "ffmpeg: $(command -v "$FF") | $(file -b "$(command -v "$FF")" | cut -c1-60) | $("$FF" -hide_banner -version | head -1)"
echo "hwaccels: $("$FF" -hide_banner -hwaccels | tail -n +2 | tr '\n' ' ')"

# bench CAM NAME "DECODE FLAGS" "ENCODE TAIL" [raw]
# raw skips the shared CPU scale, so the tail is the live argv after -i.
bench() {
  local extra=()
  if [ -n "$4" ]; then
    if [ "$5" = "raw" ]; then
      read -r -a extra <<<"$4"
    else
      read -r -a extra <<<"$SCALE $4"
    fi
  fi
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
  size=$("$FF" -hide_banner -i "$DIR/$cam.mkv" 2>&1 | grep -m1 -oE '[0-9]{2,}x[0-9]{2,}')
  sw=${size%x*}; sh=${size#*x}
  vf=$(live_vf "$sw" "$sh")
  bench "$cam" a8aa21a_software "-flags low_delay" ""; report "$cam" a8aa21a_software
  bench "$cam" pr60_software "" ""; report "$cam" pr60_software
  bench "$cam" pr60_videotoolbox "$VT" ""; report "$cam" pr60_videotoolbox
  bench "$cam" pr60_software_full_chain "" "$LIBX264"; report "$cam" pr60_software_full_chain
  bench "$cam" pr60_videotoolbox_full_chain "$VT" "$LIBX264"; report "$cam" pr60_videotoolbox_full_chain
  bench "$cam" pr60_live_software_decode_full_chain "" "-vf $CPU_VF $LIVE_ENC" raw; report "$cam" pr60_live_software_decode_full_chain
  bench "$cam" pr60_live_full_chain "$VTDEC" "-vf $vf $LIVE_ENC" raw; report "$cam" pr60_live_full_chain
done

if [ "${#captured[@]}" -gt 1 ]; then
  for cam in "${captured[@]}"; do bench "$cam" concurrent_videotoolbox "$VT" "" & done; wait
  for cam in "${captured[@]}"; do report "$cam" concurrent_videotoolbox; done
  for cam in "${captured[@]}"; do bench "$cam" concurrent_videotoolbox_full_chain "$VT" "$LIBX264" & done; wait
  for cam in "${captured[@]}"; do report "$cam" concurrent_videotoolbox_full_chain; done
  for cam in "${captured[@]}"; do
    size=$("$FF" -hide_banner -i "$DIR/$cam.mkv" 2>&1 | grep -m1 -oE '[0-9]{2,}x[0-9]{2,}')
    sw=${size%x*}; sh=${size#*x}
    bench "$cam" concurrent_live_full_chain "$VTDEC" "-vf $(live_vf "$sw" "$sh") $LIVE_ENC" raw &
  done
  wait
  for cam in "${captured[@]}"; do report "$cam" concurrent_live_full_chain; done
fi
rm -rf "$DIR"
