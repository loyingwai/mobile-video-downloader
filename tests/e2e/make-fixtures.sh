#!/usr/bin/env bash
# Generates test HLS streams with ffmpeg into tests/e2e/fixtures/.
set -euo pipefail
cd "$(dirname "$0")"
OUT=fixtures
rm -rf "$OUT" && mkdir -p "$OUT"
SRC=(-f lavfi -i "testsrc2=size=640x360:rate=25:duration=12" -f lavfi -i "sine=frequency=440:duration=12")
ENC=(-c:v libx264 -preset ultrafast -g 50 -keyint_min 50 -sc_threshold 0 -c:a aac -b:a 64k)

# 1. Master playlist with two qualities (TS segments, audio inside the video).
mkdir -p "$OUT/master"
ffmpeg -loglevel error "${SRC[@]}" -filter_complex "[0:v]split=2[a][b];[b]scale=320:180[b2]" \
  -map "[a]" -map 1:a -map "[b2]" -map 1:a "${ENC[@]}" \
  -f hls -hls_time 2 -hls_playlist_type vod -master_pl_name master.m3u8 \
  -var_stream_map "v:0,a:0 v:1,a:1" -hls_segment_filename "$OUT/master/v%v_%03d.ts" "$OUT/master/v%v.m3u8"

# 2. AES-128 encrypted single quality.
mkdir -p "$OUT/aes"
head -c 16 /dev/urandom > "$OUT/aes/enc.key"
printf 'enc.key\n%s\n' "$OUT/aes/enc.key" > "$OUT/aes/keyinfo"
ffmpeg -loglevel error "${SRC[@]}" "${ENC[@]}" -f hls -hls_time 2 -hls_playlist_type vod \
  -hls_key_info_file "$OUT/aes/keyinfo" -hls_segment_filename "$OUT/aes/s%03d.ts" "$OUT/aes/index.m3u8"
rm "$OUT/aes/keyinfo"

# 3. fMP4 segments.
mkdir -p "$OUT/fmp4"
ffmpeg -loglevel error "${SRC[@]}" "${ENC[@]}" -f hls -hls_time 2 -hls_playlist_type vod \
  -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 -hls_segment_filename "$OUT/fmp4/s%03d.m4s" "$OUT/fmp4/index.m3u8"

# 4. Separate audio track (audio group in the master playlist).
mkdir -p "$OUT/sepaudio"
ffmpeg -loglevel error "${SRC[@]}" -map 0:v -map 1:a "${ENC[@]}" \
  -f hls -hls_time 2 -hls_playlist_type vod -master_pl_name master.m3u8 \
  -var_stream_map "v:0,agroup:aud a:0,agroup:aud,language:en,name:English,default:yes" \
  -hls_segment_filename "$OUT/sepaudio/s%v_%03d.ts" "$OUT/sepaudio/p%v.m3u8"

# 5. Discontinuity: two clips joined with #EXT-X-DISCONTINUITY (like an inserted ad).
mkdir -p "$OUT/disc"
for part in a b; do
  ffmpeg -loglevel error -f lavfi -i "testsrc2=size=640x360:rate=25:duration=6" -f lavfi -i "sine=frequency=660:duration=6" \
    "${ENC[@]}" -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename "$OUT/disc/${part}%03d.ts" "$OUT/disc/${part}.m3u8"
done
{
  echo '#EXTM3U'; echo '#EXT-X-VERSION:3'; echo '#EXT-X-TARGETDURATION:2'; echo '#EXT-X-MEDIA-SEQUENCE:0'
  grep -v -E '^#EXT(M3U|-X-VERSION|-X-TARGETDURATION|-X-MEDIA-SEQUENCE|-X-PLAYLIST-TYPE|-X-ENDLIST)' "$OUT/disc/a.m3u8"
  echo '#EXT-X-DISCONTINUITY'
  grep -v -E '^#EXT(M3U|-X-VERSION|-X-TARGETDURATION|-X-MEDIA-SEQUENCE|-X-PLAYLIST-TYPE|-X-ENDLIST)' "$OUT/disc/b.m3u8"
  echo '#EXT-X-ENDLIST'
} > "$OUT/disc/index.m3u8"

# 5b. Discontinuity where the codec settings change, like a pre-roll ad:
#     a 10 s 640x360 baseline 25 fps 44.1 kHz "ad", then 20 s of 1280x720 high 30 fps 48 kHz video.
#     One MP4 file can hold only one set of settings, so the tool must save two files.
mkdir -p "$OUT/disc2"
ffmpeg -loglevel error -f lavfi -i "testsrc2=size=640x360:rate=25:duration=10" -f lavfi -i "sine=frequency=880:sample_rate=44100:duration=10" \
  -c:v libx264 -profile:v baseline -preset ultrafast -g 50 -keyint_min 50 -sc_threshold 0 -c:a aac -b:a 64k -ar 44100 \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename "$OUT/disc2/ad%03d.ts" "$OUT/disc2/ad.m3u8"
ffmpeg -loglevel error -f lavfi -i "testsrc=size=1280x720:rate=30:duration=20" -f lavfi -i "sine=frequency=330:sample_rate=48000:duration=20" \
  -c:v libx264 -profile:v high -pix_fmt yuv420p -preset ultrafast -g 60 -keyint_min 60 -sc_threshold 0 -c:a aac -b:a 96k -ar 48000 \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename "$OUT/disc2/main%03d.ts" "$OUT/disc2/main.m3u8"
{
  echo '#EXTM3U'; echo '#EXT-X-VERSION:3'; echo '#EXT-X-TARGETDURATION:2'; echo '#EXT-X-MEDIA-SEQUENCE:0'
  grep -v -E '^#EXT(M3U|-X-VERSION|-X-TARGETDURATION|-X-MEDIA-SEQUENCE|-X-PLAYLIST-TYPE|-X-ENDLIST)' "$OUT/disc2/ad.m3u8"
  echo '#EXT-X-DISCONTINUITY'
  grep -v -E '^#EXT(M3U|-X-VERSION|-X-TARGETDURATION|-X-MEDIA-SEQUENCE|-X-PLAYLIST-TYPE|-X-ENDLIST)' "$OUT/disc2/main.m3u8"
  echo '#EXT-X-ENDLIST'
} > "$OUT/disc2/index.m3u8"

# 6. DRM playlist (only the playlist; the tool must refuse it before downloading).
mkdir -p "$OUT/drm"
cat > "$OUT/drm/index.m3u8" <<'EOF'
#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXTINF:2,
s000.ts
#EXT-X-ENDLIST
EOF

# 7. Source for the simulated live stream: 120 s with continuous timestamps.
mkdir -p "$OUT/live"
ffmpeg -loglevel error -f lavfi -i "testsrc2=size=640x360:rate=25:duration=120" -f lavfi -i "sine=frequency=330:duration=120" \
  "${ENC[@]}" -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename "$OUT/live/src%03d.ts" "$OUT/live/src.m3u8"

# 8. Direct MP4 file.
ffmpeg -loglevel error -f lavfi -i "testsrc2=size=320x180:rate=25:duration=3" -c:v libx264 -preset ultrafast "$OUT/clip.mp4"

# 9. Direct MKV file.
ffmpeg -loglevel error -f lavfi -i "testsrc2=size=320x180:rate=25:duration=4" -f lavfi -i "sine=frequency=550:duration=4" \
  -c:v libx264 -preset ultrafast -c:a aac "$OUT/clip.mkv"

echo "fixtures ready"
