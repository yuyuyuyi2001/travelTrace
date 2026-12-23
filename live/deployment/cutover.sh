set -eu
release_tag='v1-09f0edb91939-20261012T135334'
case "$release_tag" in v1-*) ;; *) exit 2;; esac
release="/opt/mytravel/releases/$release_tag"
rollback="/opt/mytravel/rollback/$release_tag"
test -f "$release/release.json"
test -L /opt/mytravel/current
test ! -e "$rollback"
test ! -e /opt/mytravel/current-next
test ! -L /opt/mytravel/current-next
previous="$(readlink -f /opt/mytravel/current)"
case "$previous" in /opt/mytravel/releases/*) ;; *) exit 2;; esac
install -d -m 700 "$rollback"
printf '%s\n' "$previous" > "$rollback/previous-release.txt"
cp -a /etc/mytravel/env "$rollback/env.before"
service_stopped=0
backup_ready=0
on_exit() {
  status=$?
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ] && [ "$service_stopped" -eq 1 ]; then
    if [ "$backup_ready" -eq 1 ]; then
      if bash "$release/deployment/rollback.sh"; then
        printf 'AUTOMATIC_ROLLBACK_COMPLETED\n' >&2
      else
        printf 'AUTOMATIC_ROLLBACK_FAILED_CHECK_PRIVATE_ROLLBACK_DIR\n' >&2
      fi
    else
      systemctl start mytravel.service || true
    fi
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
systemctl stop mytravel.service
service_stopped=1
cd "$release"
MYTRAVEL_ROLLBACK_DIR="$rollback" node --input-type=module <<'NODE'
import Database from 'better-sqlite3';
const source=new Database('/var/lib/mytravel/travel.sqlite',{readonly:true});
await source.backup(process.env.MYTRAVEL_ROLLBACK_DIR+'/travel.sqlite');
source.close();
NODE
chmod 600 "$rollback/travel.sqlite" "$rollback/env.before"
backup_ready=1
install -d -m 750 -o mytravel -g mytravel /var/lib/mytravel/media /var/lib/mytravel/backups
node --input-type=module <<'NODE'
import {readFileSync,writeFileSync} from 'node:fs';
const file='/etc/mytravel/env';
let content=readFileSync(file,'utf8');
const oss=JSON.parse(readFileSync('/var/lib/mytravel/import-staging/oss-20261012/oss-env.json','utf8'));
const required=['ORIGINAL_STORAGE_BACKEND','OSS_PROFILE_ID','OSS_BUCKET','OSS_REGION','OSS_ACCESS_KEY_ID','OSS_ACCESS_KEY_SECRET','OSS_SIGNED_URL_TTL_SECONDS'];
if(Object.keys(oss).length!==required.length||required.some(key=>typeof oss[key]!=='string'||!oss[key]||/[\r\n\0]/.test(oss[key]))||oss.ORIGINAL_STORAGE_BACKEND!=='oss')throw Error('Private OSS configuration rejected');
for(const [key,value] of Object.entries({MEDIA_DIR:'/var/lib/mytravel/media',BACKUP_DIR:'/var/lib/mytravel/backups',...oss})){
  const line=key+'="'+value.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"';
  const pattern=new RegExp('^'+key+'=.*$','m');
  content=pattern.test(content)?content.replace(pattern,()=>line):content.trimEnd()+'\n'+line+'\n';
}
writeFileSync(file,content,{mode:0o600});
NODE
ln -s "$release" /opt/mytravel/current-next
mv -Tf /opt/mytravel/current-next /opt/mytravel/current
systemctl start mytravel.service
for attempt in $(seq 1 20); do
  if curl --fail --silent --max-time 2 http://127.0.0.1:3100/api/v1/health/live >/dev/null; then
    printf 'V1_HEALTHY\n'
    exit 0
  fi
  sleep 1
done
printf 'V1_HEALTH_FAILED_USE_PREPARED_ROLLBACK\n' >&2
exit 1
